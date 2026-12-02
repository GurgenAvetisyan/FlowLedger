import { Queue, type Job, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { z } from "zod";
import { logSanitizedError } from "../../logger.js";
import { FLOWLEDGER_QUEUE_PREFIX } from "../jobs/constants.js";
import type { DrizzleInsightsRepository } from "./repository.js";
import type { InsightsJobEnqueuer, InsightsService } from "./service.js";

export const FLOWLEDGER_INSIGHTS_QUEUE_NAME = "flowledger-insights";

export const INSIGHTS_JOB_NAMES = {
  refresh: "insights.refresh",
  refreshSweep: "insights.refresh.sweep",
} as const;

export const INSIGHTS_SCHEDULER_ID = "scheduler:insights.refresh.sweep";

export const insightsRefreshJobPayloadSchema = z
  .object({
    merchantId: z.string().uuid(),
    currency: z.literal("USD").default("USD"),
    preset: z.enum(["7d", "30d", "90d"]).optional(),
    start: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    end: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    trigger: z.enum(["manual", "scheduled"]).default("scheduled"),
  })
  .strict();

export const insightsSweepJobPayloadSchema = z
  .object({
    batchSize: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export type InsightsRefreshJobPayload = z.infer<typeof insightsRefreshJobPayloadSchema>;
export type InsightsSweepJobPayload = z.infer<typeof insightsSweepJobPayloadSchema>;

function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface InsightsJobQueueOptions {
  connection: Redis;
  logger: Logger;
  producerTimeoutMs: number;
  removeOnComplete?: number;
  removeOnFail?: number;
  prefix?: string;
}

export class InsightsJobQueue implements InsightsJobEnqueuer {
  readonly queue: Queue;
  private readonly defaultJobOptions: JobsOptions;

  constructor(private readonly options: InsightsJobQueueOptions) {
    this.defaultJobOptions = {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 5_000,
      },
      removeOnComplete: options.removeOnComplete ?? 100,
      removeOnFail: options.removeOnFail ?? 200,
    };
    this.queue = new Queue(FLOWLEDGER_INSIGHTS_QUEUE_NAME, {
      connection: options.connection,
      prefix: options.prefix ?? FLOWLEDGER_QUEUE_PREFIX,
      defaultJobOptions: this.defaultJobOptions,
    });
    this.queue.on("error", (error) => {
      logSanitizedError(options.logger, "BullMQ insights queue error", error);
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.options.connection.status === "ready") return;
    if (this.options.connection.status === "wait") {
      await withTimeout(
        this.options.connection.connect(),
        this.options.producerTimeoutMs,
        "Insights queue Redis connect timed out",
      );
      return;
    }
    await withTimeout(
      this.options.connection.ping(),
      this.options.producerTimeoutMs,
      "Insights queue Redis ping timed out",
    );
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.ensureConnected();
      await withTimeout(
        this.options.connection.ping(),
        this.options.producerTimeoutMs,
        "Insights queue ping timed out",
      );
      return true;
    } catch {
      return false;
    }
  }

  async enqueueRefresh(payload: {
    merchantId: string;
    currency: "USD";
    preset?: "7d" | "30d" | "90d" | undefined;
    start?: string | undefined;
    end?: string | undefined;
    trigger: "manual" | "scheduled";
    periodKey: string;
    providerMode: "rules" | "ollama" | "openai_compatible";
  }): Promise<string | undefined> {
    await this.ensureConnected();
    const safePeriodKey = payload.periodKey.replace(/[:.]/gu, "_");
    const jobId = `insights-refresh-${payload.merchantId}-${safePeriodKey}-${payload.providerMode}-${payload.trigger}`;
    const existing = await withTimeout(
      this.queue.getJob(jobId),
      this.options.producerTimeoutMs,
      "Insights queue lookup timed out",
    );
    if (existing) {
      const state = await withTimeout(
        existing.getState(),
        this.options.producerTimeoutMs,
        "Insights queue state lookup timed out",
      );
      if (
        state === "waiting" ||
        state === "active" ||
        state === "delayed" ||
        state === "waiting-children"
      ) {
        return existing.id;
      }
      await existing.remove().catch(() => undefined);
    }
    const jobData: InsightsRefreshJobPayload = {
      merchantId: payload.merchantId,
      currency: "USD",
      ...(payload.preset ? { preset: payload.preset } : {}),
      ...(payload.start ? { start: payload.start } : {}),
      ...(payload.end ? { end: payload.end } : {}),
      trigger: payload.trigger,
    };
    const job = await withTimeout(
      this.queue.add(INSIGHTS_JOB_NAMES.refresh, jobData, {
        ...this.defaultJobOptions,
        jobId,
      }),
      this.options.producerTimeoutMs,
      "Insights queue producer timed out",
    );
    return job.id;
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export class InsightsJobHandlers {
  constructor(
    private readonly options: {
      service: InsightsService;
      repository: DrizzleInsightsRepository;
      queue: InsightsJobQueue;
      logger: Logger;
      defaultBatchSize: number;
    },
  ) {}

  async process(
    job: Pick<Job, "id" | "name" | "data">,
    signal?: AbortSignal,
  ): Promise<{ processed: number }> {
    if (job.name === INSIGHTS_JOB_NAMES.refresh) {
      const payload = insightsRefreshJobPayloadSchema.parse(job.data ?? {});
      const result = await this.options.service.executeRefreshJob(payload, signal);
      this.options.logger.info(
        {
          jobId: String(job.id ?? ""),
          jobName: job.name,
          outcome: result.outcome,
          fallbackUsed: result.fallbackUsed,
        },
        "Processed insights refresh job",
      );
      return { processed: result.outcome === "completed" ? 1 : 0 };
    }

    if (job.name === INSIGHTS_JOB_NAMES.refreshSweep) {
      const payload = insightsSweepJobPayloadSchema.parse(job.data ?? {});
      const batchSize = payload.batchSize ?? this.options.defaultBatchSize;
      const candidates =
        await this.options.repository.listMerchantsNeedingDeterministicRefresh(batchSize);
      let enqueued = 0;
      for (const candidate of candidates) {
        try {
          await this.options.queue.enqueueRefresh({
            merchantId: candidate.merchantId,
            currency: "USD",
            preset: "30d",
            trigger: "scheduled",
            periodKey: candidate.periodKey,
            providerMode: "rules",
          });
          enqueued += 1;
        } catch (error) {
          logSanitizedError(
            this.options.logger,
            "Failed to enqueue scheduled merchant insight refresh",
            error,
          );
        }
      }
      return { processed: enqueued };
    }

    throw new Error(`Unsupported insights job type: ${job.name}`);
  }
}

export async function registerInsightsScheduler(
  queue: Queue,
  everyMs: number,
  batchSize: number,
  logger: Logger,
): Promise<void> {
  await queue.upsertJobScheduler(
    INSIGHTS_SCHEDULER_ID,
    { every: everyMs },
    {
      name: INSIGHTS_JOB_NAMES.refreshSweep,
      data: { batchSize },
      opts: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 5_000,
        },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    },
  );
  logger.info(
    { insightsRefreshEveryMs: everyMs, batchSize },
    "Registered BullMQ insights refresh scheduler",
  );
}
