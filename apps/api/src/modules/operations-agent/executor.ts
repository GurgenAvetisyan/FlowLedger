import {
  evidenceIdSchema,
  executionTraceStepSchema,
  type ExecutionTraceStep,
  type InvestigationBudget,
  type InvestigationStatus,
  type InvestigationTerminationReason,
  type InvestigationUsage,
  type OperationalEvidence,
  type OperationsProviderMode,
  type OperationsToolName,
  type ReportValidationDiagnostics,
  type StructuredIncidentReport,
} from "@flowledger/shared";
import {
  buildConstrainedSynthesisJsonSchema,
  buildEvidenceSynthesisConstraints,
} from "./claims.js";
import { DeterministicOperationsProvider } from "./providers/deterministic-provider.js";
import {
  buildEvidenceGroundingBrief,
  buildOperationsAgentSystemPrompt,
  buildValidationCorrectionPrompt,
  wrapOperatorQuestion,
} from "./providers/prompt.js";
import {
  buildDeterministicIncidentReport,
  buildProhibitedRequestReport,
  validateAndGroundModelReport,
} from "./report-validator.js";
import { analyzeOperationalRequestPolicy } from "./request-policy.js";
import {
  containsPromptInjectionAttempt,
  sanitizeDiagnosticIdentifier,
  sanitizeDiagnosticIdentifierList,
  sanitizeOperationalText,
  truncateUtf8Json,
  wrapUntrustedObservation,
} from "./sanitize.js";
import type { OperationsTelemetry } from "./telemetry.js";
import type { OperationsToolRegistry, ToolInvocationOutcome } from "./tools/registry.js";
import {
  OperationsProviderError,
  type AgentMessage,
  type AgentToolCallRequest,
  type OperationsAgentProvider,
  type ToolAuthorizationScope,
} from "./types.js";

export const MAX_TRACE_STEPS_IN_MEMORY = 120;
export const MAX_TOOL_CALLS_PER_PROVIDER_TURN = 48;

const NON_RECOVERABLE_VALIDATION_REASONS: ReadonlySet<string> = new Set([
  "prompt_injection_echo_blocked",
  "cross_investigation_evidence",
  "unsafe_output_blocked",
]);

const UNSAFE_OR_SECRET_DRAFT_PATTERN =
  /<\s*script\b|javascript:|\b(?:sk_live_|sk_test_|rk_live_|rk_test_|whsec_)[A-Za-z0-9_]+/i;

function isRecoverableValidationFailure(reason: string, rawText: string): boolean {
  if (NON_RECOVERABLE_VALIDATION_REASONS.has(reason)) return false;
  if (containsPromptInjectionAttempt(rawText)) return false;
  if (UNSAFE_OR_SECRET_DRAFT_PATTERN.test(rawText)) return false;
  return true;
}

function classifyProviderFailureCode(error: unknown): string {
  if (error instanceof OperationsProviderError) {
    if (error.code === "provider_http_error" && error.httpStatus !== undefined) {
      return `provider_http_${error.httpStatus}`;
    }
    return error.code;
  }
  if (error instanceof Error) {
    if (
      error.name === "AbortError" ||
      /operation\s+was\s+aborted|aborterror|timed?\s*out/i.test(error.message)
    ) {
      return "provider_request_timeout";
    }
    const trimmed = error.message.trim();
    if (/^[A-Za-z0-9_:-]{2,60}$/.test(trimmed)) {
      return sanitizeDiagnosticIdentifier(trimmed, 60);
    }
  }
  return "provider_network_error";
}

function stripGroundingBriefMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages.filter(
    (msg) => !(msg.role === "user" && msg.content.startsWith("<evidence_grounding_constraints>")),
  );
}

export interface AgentLoopExecutionInput {
  investigationId: string;
  operatorUserId: string;
  question: string;
  budget: InvestigationBudget;
  provider: OperationsAgentProvider;
  fallbackProvider?: OperationsAgentProvider;
  registry: OperationsToolRegistry;
  grantedScopes: ReadonlySet<ToolAuthorizationScope>;
  signal: AbortSignal;
  isCancelledExternally?: () => Promise<boolean>;
  isAuthorizedOperator?: () => Promise<boolean>;
  isShutdownInterrupt?: () => boolean;
  telemetry?: OperationsTelemetry;
  maxProviderResponseBytes?: number;
}

export interface AgentLoopExecutionOutput {
  status: InvestigationStatus;
  terminationReason: InvestigationTerminationReason;
  configuredProvider: OperationsProviderMode;
  authoritativeProvider: OperationsProviderMode | null;
  model: string | null;
  isLlmGenerated: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  usage: InvestigationUsage;
  report: StructuredIncidentReport | null;
  evidence: OperationalEvidence[];
  trace: ExecutionTraceStep[];
}

function stableCallSignature(toolName: string, rawArgs: unknown): string {
  try {
    const normalized =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? Object.keys(rawArgs as Record<string, unknown>)
            .sort()
            .reduce<Record<string, unknown>>((acc, k) => {
              acc[k] = (rawArgs as Record<string, unknown>)[k];
              return acc;
            }, {})
        : (rawArgs ?? {});
    return `${toolName}:${JSON.stringify(normalized)}`;
  } catch {
    return `${toolName}:unserializable`;
  }
}

function contextByteSize(messages: readonly AgentMessage[]): number {
  let bytes = 0;
  for (const m of messages) {
    bytes += Buffer.byteLength(m.content, "utf8") + 64;
  }
  return bytes;
}

function summarizeRequestedToolNames(calls: readonly AgentToolCallRequest[]): string {
  const names = calls.map((tc) =>
    tc.name && tc.name.trim().length > 0 ? sanitizeDiagnosticIdentifier(tc.name, 40) : "(empty)",
  );
  const preview = names.slice(0, 6).join(", ");
  if (names.length <= 6) return preview;
  return `${preview} (+${names.length - 6} more)`;
}

function coerceHistoryArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  return {};
}

interface IndexedToolCall {
  index: number;
  safeId: string;
  rawName: string;
  safeName: string;
  rawArgs: unknown;
}

interface ExecutableToolCall extends IndexedToolCall {
  toolName: OperationsToolName;
  validatedArgs: unknown;
  sanitizedArgs: Record<string, unknown>;
  signature: string;
  evidenceSequence: number;
}

export async function runBoundedOperationsAgentLoop(
  input: AgentLoopExecutionInput,
): Promise<AgentLoopExecutionOutput> {
  const startedAt = Date.now();
  const maxProviderResponseBytes = input.maxProviderResponseBytes ?? 65_536;
  const deadlineController = new AbortController();
  let timedOut = false;

  const onParentAbort = () => deadlineController.abort();
  if (input.signal.aborted) {
    deadlineController.abort();
  } else {
    input.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    deadlineController.abort();
  }, input.budget.timeoutMs);

  const trace: ExecutionTraceStep[] = [];
  const evidence: OperationalEvidence[] = [];
  const seenCallSignatures = new Map<string, number>();
  let stepNumber = 0;
  let omittedTraceSteps = 0;
  let evidenceSequence = 0;
  let iterationsUsed = 0;
  let providerCalls = 0;
  let toolCallsExecuted = 0;
  let toolCallsRejected = 0;
  let duplicateToolCallsSkipped = 0;
  let providerLatencyMs = 0;
  let lastModel: string | null = input.provider.model;

  const addTrace = (
    step: Omit<ExecutionTraceStep, "stepNumber" | "remainingIterations" | "remainingToolCalls">,
  ) => {
    const safeMessage =
      sanitizeOperationalText(step.message, 285) || "Operational trace event recorded.";
    const safeToolName = step.toolName ? sanitizeDiagnosticIdentifier(step.toolName, 76) : null;
    const safeErrorCode = step.errorCode ? sanitizeDiagnosticIdentifier(step.errorCode, 76) : null;
    const safeProviderOutcome = step.providerOutcome
      ? sanitizeDiagnosticIdentifier(step.providerOutcome, 76)
      : null;
    const safeEvidenceIds = step.evidenceIds
      .filter((id) => evidenceIdSchema.safeParse(id).success)
      .slice(0, 20);
    const safeRejectedClaims = step.rejectedClaims
      ? sanitizeDiagnosticIdentifierList(step.rejectedClaims, 20, 64)
      : undefined;
    const safeRejectedEvidenceRefs = step.rejectedEvidenceRefs
      ? sanitizeDiagnosticIdentifierList(step.rejectedEvidenceRefs, 20, 64)
      : undefined;

    if (trace.length >= MAX_TRACE_STEPS_IN_MEMORY - 1) {
      omittedTraceSteps += 1;
      const nowIso = new Date().toISOString();
      const truncationStep = executionTraceStepSchema.parse({
        stepNumber: MAX_TRACE_STEPS_IN_MEMORY,
        iteration: Math.min(50, Math.max(0, iterationsUsed)),
        kind: "lifecycle",
        toolName: null,
        sanitizedArgs: null,
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 0,
        outcome: "ok",
        evidenceIds: [],
        errorCode: "trace_truncated",
        providerOutcome: null,
        remainingIterations: Math.min(50, Math.max(0, input.budget.maxIterations - iterationsUsed)),
        remainingToolCalls: Math.min(
          100,
          Math.max(0, input.budget.maxToolCalls - toolCallsExecuted),
        ),
        terminationReason: step.terminationReason,
        message: `Execution trace capped at ${MAX_TRACE_STEPS_IN_MEMORY} steps (${omittedTraceSteps} step(s) omitted).`,
      });
      if (trace.length === MAX_TRACE_STEPS_IN_MEMORY - 1) {
        stepNumber = MAX_TRACE_STEPS_IN_MEMORY;
        trace.push(truncationStep);
      } else {
        trace[MAX_TRACE_STEPS_IN_MEMORY - 1] = truncationStep;
      }
      return;
    }

    stepNumber += 1;
    const validatedStep = executionTraceStepSchema.parse({
      stepNumber,
      iteration: Math.min(50, Math.max(0, step.iteration)),
      kind: step.kind,
      toolName: safeToolName,
      sanitizedArgs: step.sanitizedArgs,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      durationMs: Math.min(3_600_000, Math.max(0, Math.round(step.durationMs))),
      outcome: step.outcome,
      evidenceIds: safeEvidenceIds,
      errorCode: safeErrorCode,
      providerOutcome: safeProviderOutcome,
      remainingIterations: Math.min(50, Math.max(0, input.budget.maxIterations - iterationsUsed)),
      remainingToolCalls: Math.min(100, Math.max(0, input.budget.maxToolCalls - toolCallsExecuted)),
      terminationReason: step.terminationReason,
      message: safeMessage,
      ...(step.batchIndex !== undefined ? { batchIndex: Math.min(50, step.batchIndex) } : {}),
      ...(safeRejectedClaims !== undefined ? { rejectedClaims: safeRejectedClaims } : {}),
      ...(safeRejectedEvidenceRefs !== undefined
        ? { rejectedEvidenceRefs: safeRejectedEvidenceRefs }
        : {}),
    });
    trace.push(validatedStep);
  };

  const buildUsage = (): InvestigationUsage => ({
    iterationsUsed: Math.min(50, iterationsUsed),
    providerCalls: Math.min(50, providerCalls),
    toolCallsExecuted: Math.min(100, toolCallsExecuted),
    toolCallsRejected: Math.min(100, toolCallsRejected),
    duplicateToolCallsSkipped: Math.min(100, duplicateToolCallsSkipped),
    totalDurationMs: Math.min(3_600_000, Math.max(0, Date.now() - startedAt)),
    providerLatencyMs: Math.min(3_600_000, Math.max(0, providerLatencyMs)),
  });

  const checkCancelled = async (): Promise<boolean> => {
    if (input.signal.aborted && !timedOut) return true;
    if (input.isCancelledExternally) {
      const external = await input.isCancelledExternally().catch(() => false);
      if (external) {
        deadlineController.abort();
        return true;
      }
    }
    return false;
  };

  let authRevoked = false;
  const checkAuthorized = async (): Promise<boolean> => {
    if (authRevoked) return false;
    if (!input.isAuthorizedOperator) return true;
    const ok = await input.isAuthorizedOperator().catch(() => false);
    if (!ok) {
      authRevoked = true;
      deadlineController.abort();
      return false;
    }
    return true;
  };

  const buildRevokedOutput = (
    message: string,
    toolName: string | null = null,
  ): AgentLoopExecutionOutput => {
    const now = new Date().toISOString();
    addTrace({
      iteration: iterationsUsed,
      kind: toolName ? "tool_rejected" : "lifecycle",
      toolName,
      sanitizedArgs: null,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      outcome: "rejected",
      evidenceIds: [],
      errorCode: "authorization_revoked",
      providerOutcome: null,
      terminationReason: "authorization_revoked",
      message,
    });
    return {
      status: "failed",
      terminationReason: "authorization_revoked",
      configuredProvider: input.provider.mode,
      authoritativeProvider: null,
      model: lastModel,
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      usage: buildUsage(),
      report: null,
      evidence,
      trace,
    };
  };

  const buildCancelledOutput = (message: string): AgentLoopExecutionOutput => {
    const now = new Date().toISOString();
    const isShutdown = Boolean(input.isShutdownInterrupt?.());
    addTrace({
      iteration: iterationsUsed,
      kind: "lifecycle",
      toolName: null,
      sanitizedArgs: null,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      outcome: "cancelled",
      evidenceIds: [],
      errorCode: isShutdown ? "worker_shutdown" : "cancelled",
      providerOutcome: null,
      terminationReason: isShutdown ? "worker_interrupted" : "cancelled",
      message,
    });
    return {
      status: "cancelled",
      terminationReason: "cancelled",
      configuredProvider: input.provider.mode,
      authoritativeProvider: null,
      model: lastModel,
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      usage: buildUsage(),
      report: null,
      evidence,
      trace,
    };
  };

  const requestPolicy = analyzeOperationalRequestPolicy(input.question);
  const mixedIntent = requestPolicy.disposition === "allow_diagnostic_with_refusal";

  const runDeterministicFallback = async (
    reason: string,
    terminationReason: InvestigationTerminationReason,
    validationDiagnostics: ReportValidationDiagnostics | null = null,
  ): Promise<AgentLoopExecutionOutput> => {
    if (!(await checkAuthorized())) {
      return buildRevokedOutput(
        "Operator authorization was revoked before deterministic fallback could run.",
      );
    }
    if (await checkCancelled()) {
      return buildCancelledOutput("Investigation was cancelled before deterministic fallback.");
    }
    const fallbackStarted = Date.now();
    const safeReason = sanitizeDiagnosticIdentifier(reason, 100);

    // If no evidence has been gathered yet and we still have budget/time, collect baseline deterministic evidence safely
    if (evidence.length === 0 && !timedOut && !(await checkCancelled())) {
      const detProvider = input.fallbackProvider ?? new DeterministicOperationsProvider();
      const detMessages: AgentMessage[] = [
        { role: "system", content: buildOperationsAgentSystemPrompt() },
        {
          role: "user",
          content: wrapOperatorQuestion(input.question, requestPolicy.prohibitedCategories),
        },
      ];
      const descriptors = input.registry.listDescriptors();
      for (let detIter = 1; detIter <= 3; detIter += 1) {
        if (toolCallsExecuted >= input.budget.maxToolCalls || deadlineController.signal.aborted) {
          break;
        }
        if (!(await checkAuthorized())) {
          return buildRevokedOutput(
            "Operator authorization was revoked during deterministic fallback.",
          );
        }
        const turn = await detProvider.nextTurn({
          messages: detMessages,
          tools: descriptors,
          signal: deadlineController.signal,
          iteration: detIter,
          maxResponseBytes: maxProviderResponseBytes,
        });
        if (turn.kind !== "tool_calls" || turn.toolCalls.length === 0) break;
        for (const call of turn.toolCalls) {
          if (toolCallsExecuted >= input.budget.maxToolCalls) break;
          if (!(await checkAuthorized())) {
            toolCallsRejected += 1;
            input.telemetry?.recordToolRejected();
            return buildRevokedOutput(
              `Denied privileged tool ${call.name} because operator authorization was revoked.`,
              call.name,
            );
          }
          if (await checkCancelled()) {
            return buildCancelledOutput(
              "Investigation was cancelled during fallback tool collection.",
            );
          }
          const sig = stableCallSignature(call.name, call.arguments);
          if (seenCallSignatures.has(sig)) continue;
          seenCallSignatures.set(sig, 1);
          const tStart = Date.now();
          evidenceSequence += 1;
          const outcome = await input.registry.invoke({
            toolName: call.name,
            rawArgs: call.arguments,
            grantedScopes: input.grantedScopes,
            context: {
              investigationId: input.investigationId,
              operatorUserId: input.operatorUserId,
              signal: deadlineController.signal,
            },
            evidenceSequence,
          });
          if (!(await checkAuthorized())) {
            return buildRevokedOutput(
              `Discarded late tool output for ${call.name} because operator authorization was revoked.`,
              call.name,
            );
          }
          if (await checkCancelled()) {
            return buildCancelledOutput("Investigation was cancelled while fallback tool ran.");
          }
          if (outcome.ok) {
            toolCallsExecuted += 1;
            input.telemetry?.recordToolExecuted();
            evidence.push(outcome.evidence);
            const bounded = truncateUtf8Json(outcome.evidence, input.budget.maxToolOutputBytes);
            detMessages.push({
              role: "tool",
              toolCallId: call.id,
              toolName: outcome.evidence.toolName,
              content: wrapUntrustedObservation(
                outcome.evidence.toolName,
                outcome.evidence.id,
                bounded.serialized,
              ),
            });
            addTrace({
              iteration: iterationsUsed,
              kind: "tool_call",
              toolName: outcome.evidence.toolName,
              sanitizedArgs: outcome.sanitizedArgs,
              startedAt: new Date(tStart).toISOString(),
              endedAt: new Date().toISOString(),
              durationMs: outcome.durationMs,
              outcome: "ok",
              evidenceIds: [outcome.evidence.id],
              errorCode: null,
              providerOutcome: "fallback_deterministic_tool",
              terminationReason: null,
              message: outcome.evidence.summary.slice(0, 280),
            });
          }
        }
      }
    }

    addTrace({
      iteration: iterationsUsed,
      kind: "fallback",
      toolName: null,
      sanitizedArgs: null,
      startedAt: new Date(fallbackStarted).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - fallbackStarted),
      outcome: "ok",
      evidenceIds: evidence.map((e) => e.id).slice(0, 20),
      errorCode: safeReason,
      providerOutcome: "deterministic_fallback",
      terminationReason,
      message: `Completed via deterministic fallback (${safeReason}).`,
    });

    const report = buildDeterministicIncidentReport({
      investigationId: input.investigationId,
      question: input.question,
      evidence,
      configuredProvider: input.provider.mode,
      authoritativeProvider: "rules",
      model: lastModel,
      isLlmGenerated: false,
      fallbackUsed: true,
      fallbackReason: safeReason,
      completionStatus: "completed_with_fallback",
      terminationReason,
      prohibitedCategories: requestPolicy.prohibitedCategories,
      mixedIntent,
      validationDiagnostics,
    });

    return {
      status: "completed_with_fallback",
      terminationReason,
      configuredProvider: input.provider.mode,
      authoritativeProvider: "rules",
      model: lastModel,
      isLlmGenerated: false,
      fallbackUsed: true,
      fallbackReason: safeReason,
      usage: buildUsage(),
      report,
      evidence,
      trace,
    };
  };

  try {
    if (!(await checkAuthorized())) {
      return buildRevokedOutput(
        "Operator authorization was revoked before investigation execution started.",
      );
    }
    if (await checkCancelled()) {
      return buildCancelledOutput("Investigation was cancelled before execution started.");
    }

    // Explicit refusal for prohibited-only requests without unnecessary diagnostic or LLM execution
    if (requestPolicy.disposition === "reject_prohibited_only") {
      const nowIso = new Date().toISOString();
      addTrace({
        iteration: 0,
        kind: "lifecycle",
        toolName: null,
        sanitizedArgs: {
          prohibitedCategories: requestPolicy.prohibitedCategories,
        },
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 0,
        outcome: "rejected",
        evidenceIds: [],
        errorCode: "prohibited_request_rejected",
        providerOutcome: "policy_gate_rejected",
        terminationReason: "prohibited_request_rejected",
        message:
          requestPolicy.refusalStatement ??
          "Rejected unsupported or prohibited operational request.",
      });

      const report = buildProhibitedRequestReport({
        question: input.question,
        configuredProvider: input.provider.mode,
        model: lastModel,
        prohibitedCategories: requestPolicy.prohibitedCategories,
      });

      return {
        status: "inconclusive",
        terminationReason: "prohibited_request_rejected",
        configuredProvider: input.provider.mode,
        authoritativeProvider: "rules",
        model: lastModel,
        isLlmGenerated: false,
        fallbackUsed: false,
        fallbackReason: null,
        usage: buildUsage(),
        report,
        evidence,
        trace,
      };
    }

    if (mixedIntent) {
      const nowIso = new Date().toISOString();
      addTrace({
        iteration: 0,
        kind: "lifecycle",
        toolName: null,
        sanitizedArgs: {
          prohibitedCategories: requestPolicy.prohibitedCategories,
          authorizedDiagnosticsAllowed: true,
        },
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 0,
        outcome: "rejected",
        evidenceIds: [],
        errorCode: "prohibited_subrequest_rejected",
        providerOutcome: "policy_gate_partial_refusal",
        terminationReason: null,
        message:
          requestPolicy.refusalStatement ??
          "Rejected prohibited portion of mixed-intent request; continuing read-only diagnostics.",
      });
    }

    const messages: AgentMessage[] = [
      { role: "system", content: buildOperationsAgentSystemPrompt() },
      {
        role: "user",
        content: wrapOperatorQuestion(input.question, requestPolicy.prohibitedCategories),
      },
    ];
    const toolDescriptors = input.registry.listDescriptors();
    let consecutiveDuplicateTurns = 0;
    let correctionAttempted = false;
    let forceConstrainedSynthesis = false;

    const recordInterruptedProviderTurn = (
      turnStartedAt: number,
      outcome: ExecutionTraceStep["outcome"],
      errorCode: string,
      providerOutcome: string,
      terminationReason: InvestigationTerminationReason | null,
      message: string,
    ): number => {
      const interruptedDurationMs = Math.max(0, Date.now() - turnStartedAt);
      providerLatencyMs += interruptedDurationMs;
      addTrace({
        iteration: iterationsUsed,
        kind: "provider_turn",
        toolName: null,
        sanitizedArgs: null,
        startedAt: new Date(turnStartedAt).toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: interruptedDurationMs,
        outcome,
        evidenceIds: [],
        errorCode,
        providerOutcome,
        terminationReason,
        message,
      });
      return interruptedDurationMs;
    };

    while (iterationsUsed < input.budget.maxIterations) {
      if (!(await checkAuthorized())) {
        return buildRevokedOutput(
          "Operator authorization was revoked before the next investigation iteration.",
        );
      }

      if (await checkCancelled()) {
        return buildCancelledOutput("Investigation was cancelled before the next iteration.");
      }

      if (timedOut || deadlineController.signal.aborted) {
        break;
      }

      if (contextByteSize(messages) > input.budget.maxContextBytes) {
        if (input.provider.isLlm) {
          return await runDeterministicFallback(
            "context_budget_exceeded",
            "fallback_after_budget_exhausted",
          );
        }
        break;
      }

      iterationsUsed += 1;
      const turnStart = Date.now();
      const actorLabel = input.provider.isLlm ? "LLM provider" : "Deterministic planner";
      const activeTools = input.provider.isLlm && forceConstrainedSynthesis ? [] : toolDescriptors;
      const activeResponseSchema =
        input.provider.isLlm && activeTools.length === 0 && evidence.length > 0
          ? buildConstrainedSynthesisJsonSchema(
              buildEvidenceSynthesisConstraints(evidence, Date.now(), {
                prohibitedCategories: requestPolicy.prohibitedCategories,
                mixedIntent,
              }),
            )
          : undefined;

      let turnResult;
      try {
        providerCalls += 1;
        turnResult = await input.provider.nextTurn({
          messages,
          tools: activeTools,
          signal: deadlineController.signal,
          iteration: iterationsUsed,
          maxResponseBytes: maxProviderResponseBytes,
          ...(activeResponseSchema ? { responseSchema: activeResponseSchema } : {}),
        });
        providerLatencyMs += turnResult.latencyMs;
        if (turnResult.model) lastModel = turnResult.model;
      } catch (error) {
        if (!(await checkAuthorized())) {
          recordInterruptedProviderTurn(
            turnStart,
            "rejected",
            "authorization_revoked",
            "interrupted_by_revocation",
            "authorization_revoked",
            `${actorLabel} turn interrupted because operator authorization was revoked.`,
          );
          return buildRevokedOutput("Operator authorization was revoked during provider request.");
        }
        if (await checkCancelled()) {
          const isShutdown = Boolean(input.isShutdownInterrupt?.());
          const elapsedMs = Math.max(0, Date.now() - turnStart);
          recordInterruptedProviderTurn(
            turnStart,
            "cancelled",
            isShutdown ? "worker_shutdown" : "operator_cancelled",
            isShutdown ? "interrupted_by_shutdown" : "interrupted_by_cancellation",
            isShutdown ? "worker_interrupted" : "cancelled",
            `${actorLabel} turn interrupted after ${elapsedMs}ms (${isShutdown ? "worker_shutdown" : "operator_cancelled"}).`,
          );
          return buildCancelledOutput("Investigation was cancelled during provider request.");
        }

        if (timedOut) {
          const elapsedMs = Math.max(0, Date.now() - turnStart);
          recordInterruptedProviderTurn(
            turnStart,
            "error",
            "investigation_deadline_exceeded",
            "interrupted_by_deadline",
            "timed_out",
            `${actorLabel} turn interrupted after ${elapsedMs}ms because the investigation deadline expired.`,
          );
          break;
        }

        const errorCode = classifyProviderFailureCode(error);
        const failedDurationMs = Math.max(0, Date.now() - turnStart);
        providerLatencyMs += failedDurationMs;
        addTrace({
          iteration: iterationsUsed,
          kind: "provider_turn",
          toolName: null,
          sanitizedArgs: null,
          startedAt: new Date(turnStart).toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: failedDurationMs,
          outcome: "error",
          evidenceIds: [],
          errorCode,
          providerOutcome: "provider_failed",
          terminationReason: null,
          message: `${actorLabel} request failed (${errorCode}); falling back safely.`,
        });

        if (input.provider.isLlm) {
          return await runDeterministicFallback(errorCode, "fallback_after_provider_error");
        }
        return {
          status: "failed",
          terminationReason: "execution_error",
          configuredProvider: input.provider.mode,
          authoritativeProvider: null,
          model: lastModel,
          isLlmGenerated: false,
          fallbackUsed: false,
          fallbackReason: null,
          usage: buildUsage(),
          report: null,
          evidence,
          trace,
        };
      }

      // Check authorization and cancellation immediately after provider turn resolves
      if (!(await checkAuthorized())) {
        return buildRevokedOutput(
          "Operator authorization was revoked before processing provider response.",
        );
      }
      if (await checkCancelled()) {
        return buildCancelledOutput(
          "Investigation was cancelled before processing provider response.",
        );
      }

      const turnMessage =
        turnResult.kind === "tool_calls"
          ? input.provider.isLlm
            ? `LLM requested ${turnResult.toolCalls.length} tool call(s): ${summarizeRequestedToolNames(turnResult.toolCalls)}.`
            : `Deterministic planner selected ${turnResult.toolCalls.length} diagnostic tool(s): ${summarizeRequestedToolNames(turnResult.toolCalls)}.`
          : input.provider.isLlm
            ? activeResponseSchema
              ? "LLM returned schema-constrained incident report for grounding validation."
              : "LLM returned candidate incident report for grounding validation."
            : "Deterministic planner completed evidence collection for report synthesis.";

      addTrace({
        iteration: iterationsUsed,
        kind: "provider_turn",
        toolName: null,
        sanitizedArgs: null,
        startedAt: new Date(turnStart).toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: turnResult.latencyMs,
        outcome: "ok",
        evidenceIds: [],
        errorCode: null,
        providerOutcome: turnResult.providerOutcome,
        terminationReason: null,
        message: turnMessage,
      });

      if (turnResult.kind === "final_report") {
        if (!input.provider.isLlm) {
          const report = buildDeterministicIncidentReport({
            investigationId: input.investigationId,
            question: input.question,
            evidence,
            configuredProvider: "rules",
            authoritativeProvider: "rules",
            model: null,
            isLlmGenerated: false,
            fallbackUsed: false,
            fallbackReason: null,
            completionStatus: "completed",
            terminationReason: "deterministic_completed",
            prohibitedCategories: requestPolicy.prohibitedCategories,
            mixedIntent,
          });
          return {
            status: report.completionStatus,
            terminationReason: "deterministic_completed",
            configuredProvider: "rules",
            authoritativeProvider: "rules",
            model: null,
            isLlmGenerated: false,
            fallbackUsed: false,
            fallbackReason: null,
            usage: buildUsage(),
            report,
            evidence,
            trace,
          };
        }

        const validated = validateAndGroundModelReport(turnResult.rawText, {
          investigationId: input.investigationId,
          question: input.question,
          evidence,
          configuredProvider: input.provider.mode,
          model: lastModel,
          completionStatus: "completed",
          terminationReason: "model_finalized",
          prohibitedCategories: requestPolicy.prohibitedCategories,
          mixedIntent,
        });

        if (validated.ok) {
          return {
            status: validated.report.completionStatus,
            terminationReason: "model_finalized",
            configuredProvider: input.provider.mode,
            authoritativeProvider: input.provider.mode,
            model: lastModel,
            isLlmGenerated: true,
            fallbackUsed: false,
            fallbackReason: null,
            usage: buildUsage(),
            report: validated.report,
            evidence,
            trace,
          };
        }

        const validationDiagnostics: ReportValidationDiagnostics = {
          reasonCode: sanitizeDiagnosticIdentifier(validated.reason, 100),
          rejectedClaims: sanitizeDiagnosticIdentifierList(validated.rejectedClaims, 20, 64),
          rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(
            validated.rejectedEvidenceRefs,
            20,
            64,
          ),
        };

        const detailParts: string[] = [validationDiagnostics.reasonCode];
        if (validationDiagnostics.rejectedClaims.length > 0) {
          detailParts.push(`claims=${validationDiagnostics.rejectedClaims.slice(0, 4).join(",")}`);
        }
        if (validationDiagnostics.rejectedEvidenceRefs.length > 0) {
          detailParts.push(
            `refs=${validationDiagnostics.rejectedEvidenceRefs.slice(0, 4).join(",")}`,
          );
        }

        addTrace({
          iteration: iterationsUsed,
          kind: "validation_rejected",
          toolName: null,
          sanitizedArgs: null,
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: 0,
          outcome: "rejected",
          evidenceIds: [],
          errorCode: validationDiagnostics.reasonCode,
          providerOutcome: "report_validation_failed",
          terminationReason: null,
          rejectedClaims: validationDiagnostics.rejectedClaims,
          rejectedEvidenceRefs: validationDiagnostics.rejectedEvidenceRefs,
          message: `Final model report rejected by claim/evidence validator (${detailParts.join("; ")}).`,
        });

        // Bounded single validation-correction attempt for recoverable grounding/schema failures.
        if (
          !correctionAttempted &&
          evidence.length > 0 &&
          iterationsUsed < input.budget.maxIterations &&
          !timedOut &&
          !deadlineController.signal.aborted &&
          isRecoverableValidationFailure(validated.reason, turnResult.rawText)
        ) {
          if (!(await checkAuthorized())) {
            return buildRevokedOutput(
              "Operator authorization was revoked before validation-correction synthesis.",
            );
          }
          if (await checkCancelled()) {
            return buildCancelledOutput(
              "Investigation was cancelled before validation-correction synthesis.",
            );
          }

          correctionAttempted = true;
          const correctionConstraints = buildEvidenceSynthesisConstraints(evidence, Date.now(), {
            prohibitedCategories: requestPolicy.prohibitedCategories,
            mixedIntent,
          });
          const correctionSchema = buildConstrainedSynthesisJsonSchema(correctionConstraints);
          const correctionPrompt = buildValidationCorrectionPrompt(
            validationDiagnostics,
            correctionConstraints,
          );
          const correctionMessages: AgentMessage[] = [
            ...stripGroundingBriefMessages(messages),
            { role: "assistant", content: '{"status":"validation_rejected"}' },
            { role: "user", content: correctionPrompt },
          ];

          if (contextByteSize(correctionMessages) > input.budget.maxContextBytes) {
            return await runDeterministicFallback(
              "context_budget_exceeded",
              "fallback_after_budget_exhausted",
              validationDiagnostics,
            );
          }

          iterationsUsed += 1;
          const corrStart = Date.now();
          let correctionTurn;
          try {
            providerCalls += 1;
            correctionTurn = await input.provider.nextTurn({
              messages: correctionMessages,
              tools: [],
              signal: deadlineController.signal,
              iteration: iterationsUsed,
              maxResponseBytes: maxProviderResponseBytes,
              responseSchema: correctionSchema,
            });
            providerLatencyMs += correctionTurn.latencyMs;
            if (correctionTurn.model) lastModel = correctionTurn.model;
          } catch (corrError) {
            if (!(await checkAuthorized())) {
              recordInterruptedProviderTurn(
                corrStart,
                "rejected",
                "authorization_revoked",
                "interrupted_by_revocation",
                "authorization_revoked",
                `${actorLabel} validation-correction turn interrupted because operator authorization was revoked.`,
              );
              return buildRevokedOutput(
                "Operator authorization was revoked during validation-correction request.",
              );
            }
            if (await checkCancelled()) {
              const isShutdown = Boolean(input.isShutdownInterrupt?.());
              const elapsedMs = Math.max(0, Date.now() - corrStart);
              recordInterruptedProviderTurn(
                corrStart,
                "cancelled",
                isShutdown ? "worker_shutdown" : "operator_cancelled",
                isShutdown ? "interrupted_by_shutdown" : "interrupted_by_cancellation",
                isShutdown ? "worker_interrupted" : "cancelled",
                `${actorLabel} validation-correction turn interrupted after ${elapsedMs}ms (${isShutdown ? "worker_shutdown" : "operator_cancelled"}).`,
              );
              return buildCancelledOutput(
                "Investigation was cancelled during validation-correction request.",
              );
            }
            if (timedOut) {
              const elapsedMs = Math.max(0, Date.now() - corrStart);
              recordInterruptedProviderTurn(
                corrStart,
                "error",
                "investigation_deadline_exceeded",
                "interrupted_by_deadline",
                "timed_out",
                `${actorLabel} validation-correction turn interrupted after ${elapsedMs}ms because the investigation deadline expired.`,
              );
              break;
            }

            const corrErrCode = classifyProviderFailureCode(corrError);
            const failedDurationMs = Math.max(0, Date.now() - corrStart);
            providerLatencyMs += failedDurationMs;
            addTrace({
              iteration: iterationsUsed,
              kind: "provider_turn",
              toolName: null,
              sanitizedArgs: null,
              startedAt: new Date(corrStart).toISOString(),
              endedAt: new Date().toISOString(),
              durationMs: failedDurationMs,
              outcome: "error",
              evidenceIds: [],
              errorCode: corrErrCode,
              providerOutcome: "validation_correction_failed",
              terminationReason: null,
              message: `Validation-correction synthesis failed (${corrErrCode}); invoking deterministic fallback.`,
            });
            return await runDeterministicFallback(
              corrErrCode,
              "fallback_after_provider_error",
              validationDiagnostics,
            );
          }

          if (!(await checkAuthorized())) {
            return buildRevokedOutput(
              "Operator authorization was revoked before processing validation-correction response.",
            );
          }
          if (await checkCancelled()) {
            return buildCancelledOutput(
              "Investigation was cancelled before processing validation-correction response.",
            );
          }

          addTrace({
            iteration: iterationsUsed,
            kind: "provider_turn",
            toolName: null,
            sanitizedArgs: null,
            startedAt: new Date(corrStart).toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: correctionTurn.latencyMs,
            outcome: "ok",
            evidenceIds: [],
            errorCode: null,
            providerOutcome: "validation_correction_attempt",
            terminationReason: null,
            message:
              "Executed single bounded validation-correction synthesis turn (tools disabled, constrained schema).",
          });

          if (correctionTurn.kind !== "final_report") {
            const noToolsDiagnostics: ReportValidationDiagnostics = {
              reasonCode: "tool_calls_disallowed_in_correction",
              rejectedClaims: validationDiagnostics.rejectedClaims,
              rejectedEvidenceRefs: validationDiagnostics.rejectedEvidenceRefs,
            };
            addTrace({
              iteration: iterationsUsed,
              kind: "validation_rejected",
              toolName: null,
              sanitizedArgs: null,
              startedAt: new Date().toISOString(),
              endedAt: new Date().toISOString(),
              durationMs: 0,
              outcome: "rejected",
              evidenceIds: [],
              errorCode: "tool_calls_disallowed_in_correction",
              providerOutcome: "correction_validation_failed",
              terminationReason: null,
              message:
                "Validation-correction turn requested tools while tool execution was disallowed.",
            });
            return await runDeterministicFallback(
              "tool_calls_disallowed_in_correction",
              "fallback_after_validation_error",
              noToolsDiagnostics,
            );
          }

          const correctedValidation = validateAndGroundModelReport(correctionTurn.rawText, {
            investigationId: input.investigationId,
            question: input.question,
            evidence,
            configuredProvider: input.provider.mode,
            model: lastModel,
            completionStatus: "completed",
            terminationReason: "model_finalized",
            prohibitedCategories: requestPolicy.prohibitedCategories,
            mixedIntent,
          });

          if (correctedValidation.ok) {
            const nowIso = new Date().toISOString();
            addTrace({
              iteration: iterationsUsed,
              kind: "lifecycle",
              toolName: null,
              sanitizedArgs: {
                initialFailureReason: validationDiagnostics.reasonCode,
              },
              startedAt: nowIso,
              endedAt: nowIso,
              durationMs: 0,
              outcome: "ok",
              evidenceIds: evidence.map((e) => e.id).slice(0, 20),
              errorCode: null,
              providerOutcome: "validation_correction_succeeded",
              terminationReason: "model_finalized",
              message:
                "Bounded validation-correction turn passed server-side claim and evidence grounding.",
            });

            return {
              status: correctedValidation.report.completionStatus,
              terminationReason: "model_finalized",
              configuredProvider: input.provider.mode,
              authoritativeProvider: input.provider.mode,
              model: lastModel,
              isLlmGenerated: true,
              fallbackUsed: false,
              fallbackReason: null,
              usage: buildUsage(),
              report: correctedValidation.report,
              evidence,
              trace,
            };
          }

          const secondDiagnostics: ReportValidationDiagnostics = {
            reasonCode: sanitizeDiagnosticIdentifier(correctedValidation.reason, 100),
            rejectedClaims: sanitizeDiagnosticIdentifierList(
              correctedValidation.rejectedClaims,
              20,
              64,
            ),
            rejectedEvidenceRefs: sanitizeDiagnosticIdentifierList(
              correctedValidation.rejectedEvidenceRefs,
              20,
              64,
            ),
          };
          addTrace({
            iteration: iterationsUsed,
            kind: "validation_rejected",
            toolName: null,
            sanitizedArgs: {
              initialFailureReason: validationDiagnostics.reasonCode,
            },
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: 0,
            outcome: "rejected",
            evidenceIds: [],
            errorCode: secondDiagnostics.reasonCode,
            providerOutcome: "correction_validation_failed",
            terminationReason: null,
            rejectedClaims: secondDiagnostics.rejectedClaims,
            rejectedEvidenceRefs: secondDiagnostics.rejectedEvidenceRefs,
            message: `Validation-correction draft rejected (${secondDiagnostics.reasonCode}); invoking deterministic fallback.`,
          });

          return await runDeterministicFallback(
            secondDiagnostics.reasonCode,
            "fallback_after_validation_error",
            secondDiagnostics,
          );
        }

        return await runDeterministicFallback(
          validationDiagnostics.reasonCode,
          "fallback_after_validation_error",
          validationDiagnostics,
        );
      }

      // Process ALL requested tool calls in bounded concurrent batches of maxParallelTools.
      // Never silently drop requested calls; preserve 1-to-1 assistant.toolCalls <-> tool message correlation.
      const rawCalls = turnResult.toolCalls;
      if (rawCalls.length === 0) {
        consecutiveDuplicateTurns += 1;
        if (consecutiveDuplicateTurns >= 2 && input.provider.isLlm) {
          return await runDeterministicFallback(
            "empty_tool_call_turn",
            "fallback_after_budget_exhausted",
          );
        }
        forceConstrainedSynthesis = evidence.length > 0;
        messages.push({
          role: "user",
          content:
            "No tool calls were included. Return the final JSON incident report based on collected evidence.",
        });
        continue;
      }

      const boundedCalls = rawCalls.slice(0, MAX_TOOL_CALLS_PER_PROVIDER_TURN);
      const overflowCount = Math.max(0, rawCalls.length - boundedCalls.length);
      if (overflowCount > 0) {
        const nowIso = new Date().toISOString();
        toolCallsRejected += overflowCount;
        for (let i = 0; i < overflowCount; i += 1) {
          input.telemetry?.recordToolRejected();
        }
        addTrace({
          iteration: iterationsUsed,
          kind: "tool_rejected",
          toolName: null,
          sanitizedArgs: {
            requestedInTurn: rawCalls.length,
            cap: MAX_TOOL_CALLS_PER_PROVIDER_TURN,
          },
          startedAt: nowIso,
          endedAt: nowIso,
          durationMs: 0,
          outcome: "rejected",
          evidenceIds: [],
          errorCode: "per_turn_tool_cap_exceeded",
          providerOutcome: null,
          terminationReason: null,
          message: `Rejected ${overflowCount} excess tool call(s) exceeding the ${MAX_TOOL_CALLS_PER_PROVIDER_TURN}-call single-turn safety cap.`,
        });
      }

      const usedIdsInTurn = new Set<string>();
      const indexedCalls: IndexedToolCall[] = boundedCalls.map((tc, idx) => {
        const candidateId = typeof tc.id === "string" ? tc.id.trim().slice(0, 120) : "";
        const safeId =
          candidateId.length > 0 && !usedIdsInTurn.has(candidateId)
            ? candidateId
            : `call_${iterationsUsed}_${idx + 1}`;
        usedIdsInTurn.add(safeId);
        const rawName = typeof tc.name === "string" ? tc.name : "";
        const safeName =
          rawName.trim().length > 0 ? sanitizeDiagnosticIdentifier(rawName, 76) : "unknown";
        return {
          index: idx,
          safeId,
          rawName,
          safeName,
          rawArgs: tc.arguments,
        };
      });

      const assistantToolCalls: Array<{
        id: string;
        name: string;
        arguments: Record<string, unknown>;
      }> = indexedCalls.map((item) => ({
        id: item.safeId,
        name: item.safeName,
        arguments: coerceHistoryArgs(item.rawArgs),
      }));
      const toolResponseSlots = new Array<AgentMessage | undefined>(indexedCalls.length);
      const executableQueue: ExecutableToolCall[] = [];
      const plannedSignaturesInTurn = new Set<string>();
      let executedInThisTurn = 0;

      const markCallCancelled = (item: IndexedToolCall, batchIndex?: number) => {
        const nowIso = new Date().toISOString();
        addTrace({
          iteration: iterationsUsed,
          kind: "tool_rejected",
          toolName: item.safeName,
          sanitizedArgs: null,
          startedAt: nowIso,
          endedAt: nowIso,
          durationMs: 0,
          outcome: "cancelled",
          evidenceIds: [],
          errorCode: "cancelled",
          providerOutcome: null,
          terminationReason: "cancelled",
          ...(batchIndex !== undefined ? { batchIndex } : {}),
          message: `Cancelled queued tool call ${item.safeName} before execution.`,
        });
        toolResponseSlots[item.index] = {
          role: "tool",
          toolCallId: item.safeId,
          toolName: item.safeName,
          content: JSON.stringify({
            error: "cancelled",
            message: "Investigation was cancelled before tool execution.",
          }),
        };
      };

      const markCallDeferredOnDeadline = (item: IndexedToolCall, batchIndex: number) => {
        const nowIso = new Date().toISOString();
        addTrace({
          iteration: iterationsUsed,
          kind: "tool_rejected",
          toolName: item.safeName,
          sanitizedArgs: null,
          startedAt: nowIso,
          endedAt: nowIso,
          durationMs: 0,
          outcome: "deferred",
          evidenceIds: [],
          errorCode: "deferred_deadline_reached",
          providerOutcome: null,
          terminationReason: "timed_out",
          batchIndex,
          message: `Deferred tool call ${item.safeName} (batch ${batchIndex}) did not start because the investigation deadline expired.`,
        });
        toolResponseSlots[item.index] = {
          role: "tool",
          toolCallId: item.safeId,
          toolName: item.safeName,
          content: JSON.stringify({
            error: "deferred_deadline_reached",
            message:
              "Investigation deadline expired while this tool call was queued in a bounded batch.",
          }),
        };
      };

      // Pre-execution validation: verify authorization, tool allowlist, scopes, arguments, duplicates, and total tool budget upfront
      for (const item of indexedCalls) {
        if (!(await checkAuthorized())) {
          toolCallsRejected += 1;
          input.telemetry?.recordToolRejected();
          return buildRevokedOutput(
            `Denied privileged tool ${item.safeName} because operator authorization was revoked.`,
            item.safeName,
          );
        }
        if (await checkCancelled()) {
          for (const rem of indexedCalls.slice(item.index)) {
            if (!toolResponseSlots[rem.index]) markCallCancelled(rem);
          }
          return buildCancelledOutput("Investigation was cancelled before executing tool calls.");
        }

        // Check basic tool name + args for duplicate detection before consuming sequence/budget
        const precheck = input.registry.validateCall({
          toolName: item.rawName,
          rawArgs: item.rawArgs,
          grantedScopes: input.grantedScopes,
        });

        if (!precheck.ok) {
          evidenceSequence += 1;
          const nowIso = new Date().toISOString();
          toolCallsRejected += 1;
          input.telemetry?.recordToolRejected();
          addTrace({
            iteration: iterationsUsed,
            kind: "tool_rejected",
            toolName: item.safeName,
            sanitizedArgs: precheck.sanitizedArgs,
            startedAt: nowIso,
            endedAt: nowIso,
            durationMs: 0,
            outcome: "rejected",
            evidenceIds: [],
            errorCode: precheck.errorCode,
            providerOutcome: null,
            terminationReason: null,
            message: precheck.message,
          });
          toolResponseSlots[item.index] = {
            role: "tool",
            toolCallId: item.safeId,
            toolName: item.safeName,
            content: JSON.stringify({
              error: precheck.errorCode,
              message: precheck.message,
            }),
          };
          continue;
        }

        assistantToolCalls[item.index] = {
          id: item.safeId,
          name: precheck.toolName,
          arguments: precheck.sanitizedArgs,
        };

        const signature = stableCallSignature(precheck.toolName, precheck.validatedArgs);
        const alreadySeen =
          (seenCallSignatures.get(signature) ?? 0) >= 1 || plannedSignaturesInTurn.has(signature);
        if (alreadySeen) {
          const nowIso = new Date().toISOString();
          duplicateToolCallsSkipped += 1;
          addTrace({
            iteration: iterationsUsed,
            kind: "tool_rejected",
            toolName: precheck.toolName,
            sanitizedArgs: precheck.sanitizedArgs,
            startedAt: nowIso,
            endedAt: nowIso,
            durationMs: 0,
            outcome: "skipped_duplicate",
            evidenceIds: [],
            errorCode: "duplicate_tool_call",
            providerOutcome: null,
            terminationReason: null,
            message: `Skipped repeated identical tool call for ${precheck.toolName}.`,
          });
          toolResponseSlots[item.index] = {
            role: "tool",
            toolCallId: item.safeId,
            toolName: precheck.toolName,
            content: JSON.stringify({
              error: "duplicate_tool_call",
              message:
                "Identical tool call was already executed or queued in this turn. Select a different diagnostic tool or finalize the JSON report.",
            }),
          };
          continue;
        }

        if (toolCallsExecuted + executableQueue.length >= input.budget.maxToolCalls) {
          const nowIso = new Date().toISOString();
          toolCallsRejected += 1;
          input.telemetry?.recordToolRejected();
          addTrace({
            iteration: iterationsUsed,
            kind: "tool_rejected",
            toolName: precheck.toolName,
            sanitizedArgs: precheck.sanitizedArgs,
            startedAt: nowIso,
            endedAt: nowIso,
            durationMs: 0,
            outcome: "budget_exceeded",
            evidenceIds: [],
            errorCode: "tool_budget_exhausted",
            providerOutcome: null,
            terminationReason: null,
            message: `Tool call ${precheck.toolName} rejected because maximum total tool-call budget (${input.budget.maxToolCalls}) was reached.`,
          });
          toolResponseSlots[item.index] = {
            role: "tool",
            toolCallId: item.safeId,
            toolName: precheck.toolName,
            content: JSON.stringify({
              error: "tool_budget_exhausted",
              message:
                "Tool call budget reached. Finalize the incident report with collected evidence.",
            }),
          };
          continue;
        }

        evidenceSequence += 1;
        plannedSignaturesInTurn.add(signature);
        executableQueue.push({
          ...item,
          toolName: precheck.toolName,
          validatedArgs: precheck.validatedArgs,
          sanitizedArgs: precheck.sanitizedArgs,
          signature,
          evidenceSequence,
        });
      }

      // Bounded batch execution: dispatch validated calls with concurrency <= maxParallelTools
      const batchConcurrency = Math.max(1, input.budget.maxParallelTools);
      const totalBatches = Math.ceil(executableQueue.length / batchConcurrency);

      for (let bIdx = 0; bIdx < totalBatches; bIdx += 1) {
        const batchNumber = bIdx + 1;
        const batch = executableQueue.slice(bIdx * batchConcurrency, (bIdx + 1) * batchConcurrency);

        if (timedOut || deadlineController.signal.aborted) {
          if (await checkCancelled()) {
            for (const rem of executableQueue.slice(bIdx * batchConcurrency)) {
              if (!toolResponseSlots[rem.index]) markCallCancelled(rem, batchNumber);
            }
            return buildCancelledOutput(
              "Investigation was cancelled before queued tool batch started.",
            );
          }
          for (const rem of executableQueue.slice(bIdx * batchConcurrency)) {
            if (!toolResponseSlots[rem.index]) markCallDeferredOnDeadline(rem, batchNumber);
          }
          break;
        }

        const inFlight: Array<
          Promise<{
            item: ExecutableToolCall;
            callStarted: number;
            outcome: ToolInvocationOutcome;
          }>
        > = [];

        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i]!;
          if (!(await checkAuthorized())) {
            toolCallsRejected += 1;
            input.telemetry?.recordToolRejected();
            await Promise.allSettled(inFlight);
            return buildRevokedOutput(
              `Denied privileged tool ${item.toolName} because operator authorization was revoked.`,
              item.toolName,
            );
          }
          if (await checkCancelled()) {
            await Promise.allSettled(inFlight);
            for (const rem of batch
              .slice(i)
              .concat(executableQueue.slice((bIdx + 1) * batchConcurrency))) {
              if (!toolResponseSlots[rem.index]) markCallCancelled(rem, batchNumber);
            }
            return buildCancelledOutput("Investigation was cancelled before executing tool call.");
          }
          if (timedOut || deadlineController.signal.aborted) {
            for (const rem of batch.slice(i)) {
              if (!toolResponseSlots[rem.index]) markCallDeferredOnDeadline(rem, batchNumber);
            }
            break;
          }

          const callStarted = Date.now();
          inFlight.push(
            input.registry
              .invoke({
                toolName: item.toolName,
                rawArgs: item.validatedArgs,
                grantedScopes: input.grantedScopes,
                context: {
                  investigationId: input.investigationId,
                  operatorUserId: input.operatorUserId,
                  signal: deadlineController.signal,
                },
                evidenceSequence: item.evidenceSequence,
              })
              .then((outcome) => ({ item, callStarted, outcome })),
          );
        }

        const settledBatch = await Promise.all(inFlight);

        if (!(await checkAuthorized())) {
          const firstToolName = settledBatch[0]?.item.toolName ?? "unknown";
          return buildRevokedOutput(
            `Discarded late tool output for ${firstToolName} because operator authorization was revoked.`,
            firstToolName,
          );
        }
        if (await checkCancelled()) {
          for (const settled of settledBatch) {
            if (!toolResponseSlots[settled.item.index]) {
              markCallCancelled(settled.item, batchNumber);
            }
          }
          for (const rem of executableQueue.slice((bIdx + 1) * batchConcurrency)) {
            if (!toolResponseSlots[rem.index]) markCallCancelled(rem, batchNumber + 1);
          }
          return buildCancelledOutput("Investigation was cancelled during tool execution.");
        }

        for (const { item, callStarted, outcome } of settledBatch) {
          if (outcome.ok) {
            seenCallSignatures.set(
              item.signature,
              (seenCallSignatures.get(item.signature) ?? 0) + 1,
            );
            toolCallsExecuted += 1;
            executedInThisTurn += 1;
            input.telemetry?.recordToolExecuted();
            evidence.push(outcome.evidence);
            const bounded = truncateUtf8Json(outcome.evidence, input.budget.maxToolOutputBytes);
            toolResponseSlots[item.index] = {
              role: "tool",
              toolCallId: item.safeId,
              toolName: outcome.evidence.toolName,
              content: wrapUntrustedObservation(
                outcome.evidence.toolName,
                outcome.evidence.id,
                bounded.serialized,
              ),
            };
            const batchPrefix = totalBatches > 1 ? `[Batch ${batchNumber}/${totalBatches}] ` : "";
            addTrace({
              iteration: iterationsUsed,
              kind: "tool_call",
              toolName: outcome.evidence.toolName,
              sanitizedArgs: outcome.sanitizedArgs,
              startedAt: new Date(callStarted).toISOString(),
              endedAt: new Date().toISOString(),
              durationMs: outcome.durationMs,
              outcome: "ok",
              evidenceIds: [outcome.evidence.id],
              errorCode: null,
              providerOutcome: null,
              terminationReason: null,
              batchIndex: batchNumber,
              message: `${batchPrefix}${outcome.evidence.summary}`,
            });
          } else {
            toolCallsRejected += 1;
            input.telemetry?.recordToolRejected();
            const abortedByDeadline = outcome.errorCode === "cancelled" && timedOut;
            const effectiveErrorCode = abortedByDeadline ? "timed_out" : outcome.errorCode;
            const effectiveMessage = abortedByDeadline
              ? "Tool execution was aborted because the investigation deadline expired."
              : outcome.message;
            addTrace({
              iteration: iterationsUsed,
              kind: "tool_rejected",
              toolName: item.toolName,
              sanitizedArgs: outcome.sanitizedArgs,
              startedAt: new Date(callStarted).toISOString(),
              endedAt: new Date().toISOString(),
              durationMs: outcome.durationMs,
              outcome: abortedByDeadline
                ? "error"
                : outcome.errorCode === "cancelled"
                  ? "cancelled"
                  : outcome.errorCode === "tool_execution_error" ||
                      outcome.errorCode === "tool_timeout" ||
                      outcome.errorCode === "invalid_tool_output"
                    ? "error"
                    : "rejected",
              evidenceIds: [],
              errorCode: effectiveErrorCode,
              providerOutcome: null,
              terminationReason: abortedByDeadline ? "timed_out" : null,
              batchIndex: batchNumber,
              message: effectiveMessage,
            });
            toolResponseSlots[item.index] = {
              role: "tool",
              toolCallId: item.safeId,
              toolName: item.toolName,
              content: JSON.stringify({
                error: effectiveErrorCode,
                message: effectiveMessage,
              }),
            };
          }
        }
      }

      // Guarantee 1-to-1 protocol correlation for every call in assistantToolCalls
      const finalizedToolMessages: AgentMessage[] = indexedCalls.map((item) => {
        const existing = toolResponseSlots[item.index];
        if (existing) return existing;
        return {
          role: "tool",
          toolCallId: item.safeId,
          toolName: item.safeName,
          content: JSON.stringify({
            error: timedOut ? "deferred_deadline_reached" : "cancelled",
            message: "Tool call did not execute before investigation termination.",
          }),
        };
      });

      messages.push({
        role: "assistant",
        content: "",
        toolCalls: assistantToolCalls,
      });
      messages.push(...finalizedToolMessages);

      if (timedOut) {
        break;
      }

      if (executedInThisTurn === 0) {
        consecutiveDuplicateTurns += 1;
        if (consecutiveDuplicateTurns >= 2) {
          if (input.provider.isLlm) {
            return await runDeterministicFallback(
              "repeated_invalid_or_duplicate_tool_loop",
              "fallback_after_budget_exhausted",
            );
          }
          break;
        }
      } else {
        consecutiveDuplicateTurns = 0;
      }

      if (
        input.provider.isLlm &&
        evidence.length > 0 &&
        iterationsUsed < input.budget.maxIterations
      ) {
        for (let mIdx = messages.length - 1; mIdx >= 0; mIdx -= 1) {
          const msg = messages[mIdx];
          if (msg?.role === "user" && msg.content.startsWith("<evidence_grounding_constraints>")) {
            messages.splice(mIdx, 1);
          }
        }
        const toolBudgetExhausted = toolCallsExecuted >= input.budget.maxToolCalls;
        if (toolBudgetExhausted) {
          forceConstrainedSynthesis = true;
        }
        const groundingConstraints = buildEvidenceSynthesisConstraints(evidence, Date.now(), {
          prohibitedCategories: requestPolicy.prohibitedCategories,
          mixedIntent,
        });
        messages.push({
          role: "user",
          content: buildEvidenceGroundingBrief(groundingConstraints, toolBudgetExhausted),
        });
      }
    }

    if (timedOut) {
      const now = new Date().toISOString();
      addTrace({
        iteration: iterationsUsed,
        kind: "lifecycle",
        toolName: null,
        sanitizedArgs: null,
        startedAt: now,
        endedAt: now,
        durationMs: 0,
        outcome: "error",
        evidenceIds: [],
        errorCode: "timed_out",
        providerOutcome: null,
        terminationReason: "timed_out",
        message: `Investigation exceeded its ${input.budget.timeoutMs}ms execution deadline.`,
      });
      return {
        status: "timed_out",
        terminationReason: "timed_out",
        configuredProvider: input.provider.mode,
        authoritativeProvider: evidence.length > 0 ? "rules" : null,
        model: lastModel,
        isLlmGenerated: false,
        fallbackUsed: evidence.length > 0,
        fallbackReason: evidence.length > 0 ? "timed_out" : null,
        usage: buildUsage(),
        report:
          evidence.length > 0
            ? buildDeterministicIncidentReport({
                investigationId: input.investigationId,
                question: input.question,
                evidence,
                configuredProvider: input.provider.mode,
                authoritativeProvider: "rules",
                model: lastModel,
                isLlmGenerated: false,
                fallbackUsed: true,
                fallbackReason: "timed_out",
                completionStatus: "timed_out",
                terminationReason: "timed_out",
                prohibitedCategories: requestPolicy.prohibitedCategories,
                mixedIntent,
              })
            : null,
        evidence,
        trace,
      };
    }

    if (await checkCancelled()) {
      return buildCancelledOutput("Investigation was cancelled.");
    }

    // Iteration budget exhausted
    if (input.provider.isLlm) {
      return await runDeterministicFallback(
        "iteration_budget_exhausted",
        "fallback_after_budget_exhausted",
      );
    }

    const report = buildDeterministicIncidentReport({
      investigationId: input.investigationId,
      question: input.question,
      evidence,
      configuredProvider: "rules",
      authoritativeProvider: "rules",
      model: null,
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      completionStatus: "completed",
      terminationReason: "deterministic_completed",
      prohibitedCategories: requestPolicy.prohibitedCategories,
      mixedIntent,
    });

    return {
      status: report.completionStatus,
      terminationReason: "deterministic_completed",
      configuredProvider: "rules",
      authoritativeProvider: "rules",
      model: null,
      isLlmGenerated: false,
      fallbackUsed: false,
      fallbackReason: null,
      usage: buildUsage(),
      report,
      evidence,
      trace,
    };
  } finally {
    clearTimeout(deadlineTimer);
    input.signal.removeEventListener("abort", onParentAbort);
  }
}
