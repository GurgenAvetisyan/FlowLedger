import {
  operationsStatusResponseSchema,
  type InvestigationBudget,
  type InvestigationDetail,
  type InvestigationListQuery,
  type InvestigationListResponse,
  type OperationsStatusResponse,
} from "@flowledger/shared";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppConfig } from "../../config.js";
import { HttpError } from "../../middleware/errors.js";
import { FLOWLEDGER_QUEUE_PREFIX } from "../jobs/constants.js";
import type { OperationsJobQueue } from "./jobs.js";
import type { OperationsTelemetry } from "./telemetry.js";
import { FLOWLEDGER_OPERATIONS_QUEUE_NAME } from "./tools/collectors.js";
import type { OperationsToolRegistry } from "./tools/registry.js";
import type { OperationsAgentProvider, OperationsRepository } from "./types.js";

export interface OperationsServiceDependencies {
  config: AppConfig;
  repository: OperationsRepository;
  provider: OperationsAgentProvider;
  registry: OperationsToolRegistry;
  jobQueue: Pick<OperationsJobQueue, "enqueueInvestigation">;
  queueConnection: Redis;
  telemetry: OperationsTelemetry;
  logger: Logger;
}

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const MAX_QUEUED_INVESTIGATIONS_PER_OPERATOR = 3;

export class OperationsService {
  constructor(private readonly deps: OperationsServiceDependencies) {}

  defaultBudget(): InvestigationBudget {
    return {
      maxIterations: this.deps.config.OPERATIONS_AGENT_MAX_ITERATIONS,
      maxToolCalls: this.deps.config.OPERATIONS_AGENT_MAX_TOOL_CALLS,
      maxParallelTools: this.deps.config.OPERATIONS_AGENT_MAX_PARALLEL_TOOLS,
      timeoutMs: this.deps.config.OPERATIONS_AGENT_TIMEOUT_MS,
      maxContextBytes: 48_000,
      maxToolOutputBytes: 12_288,
    };
  }

  async createInvestigation(
    operatorUserId: string,
    question: string,
  ): Promise<InvestigationDetail> {
    if (question.length > this.deps.config.OPERATIONS_AGENT_MAX_QUESTION_LENGTH) {
      throw new HttpError(400, "Investigation question exceeds maximum allowed length");
    }

    const pendingQueued =
      await this.deps.repository.countQueuedInvestigationsForOperator(operatorUserId);
    if (pendingQueued >= MAX_QUEUED_INVESTIGATIONS_PER_OPERATOR) {
      throw new HttpError(
        429,
        "Too many queued operations investigations for this operator; wait for active work to finish or cancel an existing request",
      );
    }

    const budget = this.defaultBudget();
    const record = await this.deps.repository.createInvestigation({
      requestedByUserId: operatorUserId,
      question,
      configuredProvider: this.deps.provider.mode,
      model: this.deps.provider.model,
      budget,
      expiresAt: new Date(Date.now() + DEFAULT_RETENTION_MS),
    });

    this.deps.telemetry.recordCreated();

    try {
      await this.deps.jobQueue.enqueueInvestigation({
        investigationId: record.id,
        requestedByUserId: operatorUserId,
      });
    } catch {
      await this.deps.repository
        .markQueuedEnqueueFailed(record.id, operatorUserId, "queue_enqueue_failed")
        .catch(() => undefined);
      await this.deps.repository.recordAuditEvent({
        investigationId: record.id,
        actorUserId: operatorUserId,
        eventType: "investigation_enqueue_failed",
      });
      throw new HttpError(503, "Operations background queue is temporarily unavailable");
    }

    return this.deps.repository.toDetail(record);
  }

  async listInvestigations(query: InvestigationListQuery): Promise<InvestigationListResponse> {
    const result = await this.deps.repository.listInvestigations({
      limit: query.limit,
      offset: query.offset,
      status: query.status,
    });
    return {
      items: result.items,
      limit: query.limit,
      offset: query.offset,
      total: result.total,
    };
  }

  async getInvestigation(id: string): Promise<InvestigationDetail> {
    const record = await this.deps.repository.getInvestigationById(id);
    if (!record) {
      throw new HttpError(404, "Operations investigation not found");
    }
    return this.deps.repository.toDetail(record);
  }

  async cancelInvestigation(id: string, actorUserId: string): Promise<InvestigationDetail> {
    const existing = await this.deps.repository.getInvestigationById(id);
    if (!existing) {
      throw new HttpError(404, "Operations investigation not found");
    }
    if (existing.status !== "queued" && existing.status !== "running") {
      return this.deps.repository.toDetail(existing);
    }

    const updated = await this.deps.repository.requestCancellation(id, actorUserId);
    if (updated?.status === "cancelled") {
      this.deps.telemetry.recordCancelled();
    }
    const latest = updated ?? (await this.deps.repository.getInvestigationById(id));
    if (!latest) {
      throw new HttpError(404, "Operations investigation not found");
    }
    return this.deps.repository.toDetail(latest);
  }

  async getStatus(): Promise<OperationsStatusResponse> {
    const controller = new AbortController();
    const availability = this.deps.provider.checkAvailability
      ? await this.deps.provider
          .checkAvailability(controller.signal)
          .catch(() => "unavailable" as const)
      : ("not_checked" as const);

    let queueAvailability: "available" | "unavailable";
    let waiting: number | null = null;
    let active: number | null = null;
    let delayed: number | null = null;
    let failed: number | null = null;

    const queue = new Queue(FLOWLEDGER_OPERATIONS_QUEUE_NAME, {
      connection: this.deps.queueConnection,
      prefix: FLOWLEDGER_QUEUE_PREFIX,
    });
    try {
      const counts = await Promise.race([
        queue.getJobCounts("waiting", "active", "delayed", "failed"),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 1_500)),
      ]);
      queueAvailability = "available";
      waiting = counts.waiting ?? 0;
      active = counts.active ?? 0;
      delayed = counts.delayed ?? 0;
      failed = counts.failed ?? 0;
    } catch {
      queueAvailability = "unavailable";
    } finally {
      await queue.close().catch(() => undefined);
    }

    const executionModeLabel =
      this.deps.provider.mode === "rules"
        ? "Deterministic runbook-driven investigation (rules)"
        : this.deps.provider.mode === "ollama"
          ? `Local Ollama tool-calling agent (${this.deps.provider.model ?? "unknown"})`
          : `OpenAI-compatible tool-calling agent (${this.deps.provider.model ?? "unknown"})`;

    return operationsStatusResponseSchema.parse({
      configuredProvider: this.deps.provider.mode,
      model: this.deps.provider.model,
      providerAvailability: availability,
      executionModeLabel,
      registeredTools: this.deps.registry.listNames(),
      budgetDefaults: this.defaultBudget(),
      concurrency: {
        globalLimit: this.deps.config.OPERATIONS_AGENT_GLOBAL_CONCURRENCY,
        operatorLimit: this.deps.config.OPERATIONS_AGENT_OPERATOR_CONCURRENCY,
        workerConcurrency: this.deps.config.OPERATIONS_AGENT_WORKER_CONCURRENCY,
      },
      queue: {
        name: FLOWLEDGER_OPERATIONS_QUEUE_NAME,
        availability: queueAvailability,
        waiting,
        active,
        delayed,
        failed,
      },
      telemetry: this.deps.telemetry.snapshot(),
      observedAt: new Date().toISOString(),
    });
  }
}
