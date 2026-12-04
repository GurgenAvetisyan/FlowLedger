import type {
  ExecutionTraceStep,
  InvestigationBudget,
  InvestigationDetail,
  InvestigationStatus,
  InvestigationSummary,
  InvestigationTerminationReason,
  InvestigationUsage,
  OperationalEvidence,
  OperationsProviderMode,
  OperationsToolName,
  StructuredIncidentReport,
} from "@flowledger/shared";
import type { z } from "zod";

export type ToolAuthorizationScope = "platform:operations:read";

export type EvidenceClassification =
  | "service_health"
  | "queue_metrics"
  | "payment_metrics"
  | "recent_errors"
  | "database_health"
  | "provider_status"
  | "deployment_info"
  | "runbook";

export interface ToolExecutionContext {
  investigationId: string;
  operatorUserId: string;
  signal: AbortSignal;
}

export interface ToolExecutionResult {
  scope: string;
  availability: OperationalEvidence["availability"];
  source: string;
  freshness: string;
  limitations: string[];
  summary: string;
  data: Record<string, unknown>;
}

export interface OperationsToolDefinition<
  TInput extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> {
  name: OperationsToolName;
  description: string;
  inputSchema: TInput;
  outputSchema: TOutput;
  jsonSchemaParameters: Record<string, unknown>;
  requiredScope: ToolAuthorizationScope;
  timeoutMs: number;
  maxOutputBytes: number;
  evidenceClassification: EvidenceClassification;
  execute(input: z.infer<TInput>, context: ToolExecutionContext): Promise<ToolExecutionResult>;
}

export interface AgentToolDescriptor {
  name: OperationsToolName;
  description: string;
  parameters: Record<string, unknown>;
}

export interface AgentToolCallRequest {
  id: string;
  name: string;
  arguments: unknown;
}

export type AgentMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName: string;
      content: string;
    };

export interface ModelFinalReportDraft {
  title?: string;
  executiveSummary?: string;
  claimIds: string[];
  evidenceIds: string[];
  possibleContributingCauses?: Array<{
    statement: string;
    classification: "supported_hypothesis" | "unverified_possibility";
    evidenceIds: string[];
  }>;
  alternativeHypotheses?: Array<{
    statement: string;
    classification: "supported_hypothesis" | "unverified_possibility";
    evidenceIds: string[];
  }>;
  missingEvidence?: string[];
  recommendedActionIds?: string[];
  relevantRunbooks?: string[];
  modelNote?: string | null;
}

export type AgentProviderTurnResult =
  | {
      kind: "tool_calls";
      toolCalls: AgentToolCallRequest[];
      latencyMs: number;
      model: string | null;
      providerOutcome: string;
    }
  | {
      kind: "final_report";
      rawText: string;
      latencyMs: number;
      model: string | null;
      providerOutcome: string;
    };

export type OperationsProviderErrorCode =
  | "provider_request_timeout"
  | "investigation_deadline_exceeded"
  | "operator_cancelled"
  | "worker_shutdown"
  | "provider_http_error"
  | "provider_network_error"
  | "provider_malformed_response"
  | "provider_response_too_large";

export class OperationsProviderError extends Error {
  readonly code: OperationsProviderErrorCode;
  readonly httpStatus?: number;

  constructor(code: OperationsProviderErrorCode, message: string, httpStatus?: number) {
    super(message);
    this.name = "OperationsProviderError";
    this.code = code;
    if (httpStatus !== undefined) {
      this.httpStatus = httpStatus;
    }
  }
}

export interface OperationsAgentProvider {
  readonly mode: OperationsProviderMode;
  readonly model: string | null;
  readonly isLlm: boolean;
  nextTurn(input: {
    messages: AgentMessage[];
    tools: AgentToolDescriptor[];
    signal: AbortSignal;
    iteration: number;
    maxResponseBytes: number;
    responseSchema?: Record<string, unknown>;
  }): Promise<AgentProviderTurnResult>;
  checkAvailability?(
    signal: AbortSignal,
  ): Promise<"available" | "degraded" | "unavailable" | "not_checked">;
}

export interface InvestigationRecord {
  id: string;
  requestedByUserId: string;
  question: string;
  status: InvestigationStatus;
  terminationReason: InvestigationTerminationReason | null;
  configuredProvider: OperationsProviderMode;
  authoritativeProvider: OperationsProviderMode | null;
  model: string | null;
  isLlmGenerated: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  budget: InvestigationBudget;
  usage: InvestigationUsage | null;
  report: StructuredIncidentReport | null;
  evidence: OperationalEvidence[];
  trace: ExecutionTraceStep[];
  workerClaimToken: string | null;
  cancelRequestedAt: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  expiresAt: Date;
  updatedAt: Date;
}

export interface OperationsRepository {
  isActiveOperator(userId: string): Promise<boolean>;
  grantOperator(userId: string, grantedBy: string, note?: string | null): Promise<void>;
  revokeOperator(userId: string, revokedBy: string, note?: string | null): Promise<boolean>;
  listOperators(): Promise<
    Array<{
      userId: string;
      email: string;
      role: "operator";
      status: "active" | "revoked";
      grantedBy: string;
      note: string | null;
      grantedAt: Date;
      revokedAt: Date | null;
    }>
  >;
  createInvestigation(input: {
    requestedByUserId: string;
    question: string;
    configuredProvider: OperationsProviderMode;
    model: string | null;
    budget: InvestigationBudget;
    expiresAt: Date;
  }): Promise<InvestigationRecord>;
  getInvestigationById(id: string): Promise<InvestigationRecord | undefined>;
  listInvestigations(query: {
    limit: number;
    offset: number;
    status?: InvestigationStatus;
  }): Promise<{ items: InvestigationSummary[]; total: number }>;
  claimQueuedInvestigation(id: string, claimToken: string): Promise<InvestigationRecord | null>;
  renewInvestigationOwnership(id: string, claimToken: string): Promise<boolean>;
  isCancellationRequested(id: string): Promise<boolean>;
  requestCancellation(id: string, actorUserId: string): Promise<InvestigationRecord | null>;
  markQueuedEnqueueFailed(id: string, actorUserId: string, reason: string): Promise<boolean>;
  countQueuedInvestigationsForOperator(operatorUserId: string): Promise<number>;
  findRediscoverableQueuedInvestigations(
    olderThanMs: number,
    maxAgeMs: number,
    limit?: number,
  ): Promise<Array<{ id: string; requestedByUserId: string }>>;
  expireStaleQueuedInvestigations(maxAgeMs: number): Promise<number>;
  completeInvestigation(input: {
    id: string;
    claimToken: string;
    status: InvestigationStatus;
    terminationReason: InvestigationTerminationReason;
    authoritativeProvider: OperationsProviderMode | null;
    model: string | null;
    isLlmGenerated: boolean;
    fallbackUsed: boolean;
    fallbackReason: string | null;
    usage: InvestigationUsage;
    report: StructuredIncidentReport | null;
    evidence: OperationalEvidence[];
    trace: ExecutionTraceStep[];
  }): Promise<InvestigationRecord | null>;
  markOrphanedRunningInvestigationsInterrupted(
    reason?: string,
    staleAfterMs?: number,
  ): Promise<number>;
  recordAuditEvent(input: {
    investigationId?: string | null;
    actorUserId?: string | null;
    eventType: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  toDetail(record: InvestigationRecord): InvestigationDetail;
  toSummary(record: InvestigationRecord): InvestigationSummary;
}
