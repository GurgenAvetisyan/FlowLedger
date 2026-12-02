import type {
  ExecutionTraceStep,
  InvestigationBudget,
  InvestigationStatus,
  InvestigationTerminationReason,
  InvestigationUsage,
  OperationalEvidence,
  OperationsProviderMode,
  StructuredIncidentReport,
} from "@flowledger/shared";
import { DeterministicOperationsProvider } from "./providers/deterministic-provider.js";
import { buildOperationsAgentSystemPrompt, wrapOperatorQuestion } from "./providers/prompt.js";
import {
  buildDeterministicIncidentReport,
  validateAndGroundModelReport,
} from "./report-validator.js";
import { truncateUtf8Json, wrapUntrustedObservation } from "./sanitize.js";
import type { OperationsTelemetry } from "./telemetry.js";
import type { OperationsToolRegistry } from "./tools/registry.js";
import type { AgentMessage, OperationsAgentProvider, ToolAuthorizationScope } from "./types.js";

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
  telemetry?: OperationsTelemetry;
  maxProviderResponseBytes?: number;
}

export interface AgentLoopExecutionOutput {
  status: InvestigationStatus;
  terminationReason: InvestigationTerminationReason;
  configuredProvider: OperationsProviderMode;
  authoritativeProvider: OperationsProviderMode;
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
    if (trace.length >= 195) return;
    stepNumber += 1;
    trace.push({
      ...step,
      stepNumber,
      remainingIterations: Math.max(0, input.budget.maxIterations - iterationsUsed),
      remainingToolCalls: Math.max(0, input.budget.maxToolCalls - toolCallsExecuted),
    });
  };

  const buildUsage = (): InvestigationUsage => ({
    iterationsUsed,
    providerCalls,
    toolCallsExecuted,
    toolCallsRejected,
    duplicateToolCallsSkipped,
    totalDurationMs: Math.max(0, Date.now() - startedAt),
    providerLatencyMs,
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
      authoritativeProvider: input.provider.mode,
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
      errorCode: "cancelled",
      providerOutcome: null,
      terminationReason: "cancelled",
      message,
    });
    return {
      status: "cancelled",
      terminationReason: "cancelled",
      configuredProvider: input.provider.mode,
      authoritativeProvider: input.provider.mode,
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

  const runDeterministicFallback = async (
    reason: string,
    terminationReason: InvestigationTerminationReason,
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
    // If no evidence has been gathered yet and we still have budget/time, collect baseline deterministic evidence safely
    if (evidence.length === 0 && !timedOut && !(await checkCancelled())) {
      const detProvider = input.fallbackProvider ?? new DeterministicOperationsProvider();
      const detMessages: AgentMessage[] = [
        { role: "system", content: buildOperationsAgentSystemPrompt() },
        { role: "user", content: wrapOperatorQuestion(input.question) },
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
        for (const call of turn.toolCalls.slice(0, input.budget.maxParallelTools)) {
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
      errorCode: reason,
      providerOutcome: "deterministic_fallback",
      terminationReason,
      message: `Completed via deterministic fallback (${reason}).`,
    });

    const report = buildDeterministicIncidentReport({
      question: input.question,
      evidence,
      configuredProvider: input.provider.mode,
      authoritativeProvider: "rules",
      model: lastModel,
      isLlmGenerated: false,
      fallbackUsed: true,
      fallbackReason: reason,
      completionStatus: "completed_with_fallback",
      terminationReason,
    });

    return {
      status: "completed_with_fallback",
      terminationReason,
      configuredProvider: input.provider.mode,
      authoritativeProvider: "rules",
      model: lastModel,
      isLlmGenerated: false,
      fallbackUsed: true,
      fallbackReason: reason,
      usage: buildUsage(),
      report,
      evidence,
      trace,
    };
  };

  try {
    const messages: AgentMessage[] = [
      { role: "system", content: buildOperationsAgentSystemPrompt() },
      { role: "user", content: wrapOperatorQuestion(input.question) },
    ];
    const toolDescriptors = input.registry.listDescriptors();
    let consecutiveDuplicateTurns = 0;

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
      let turnResult;
      try {
        providerCalls += 1;
        turnResult = await input.provider.nextTurn({
          messages,
          tools: toolDescriptors,
          signal: deadlineController.signal,
          iteration: iterationsUsed,
          maxResponseBytes: maxProviderResponseBytes,
        });
        providerLatencyMs += turnResult.latencyMs;
        if (turnResult.model) lastModel = turnResult.model;
      } catch (error) {
        if (!(await checkAuthorized())) {
          return buildRevokedOutput("Operator authorization was revoked during provider request.");
        }
        if (await checkCancelled()) {
          return buildCancelledOutput("Investigation was cancelled during provider request.");
        }

        if (timedOut) {
          break;
        }

        const errorCode =
          error instanceof Error && error.message ? error.message.slice(0, 60) : "provider_error";
        addTrace({
          iteration: iterationsUsed,
          kind: "provider_turn",
          toolName: null,
          sanitizedArgs: null,
          startedAt: new Date(turnStart).toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - turnStart),
          outcome: "error",
          evidenceIds: [],
          errorCode,
          providerOutcome: "provider_failed",
          terminationReason: null,
          message: `Provider request failed (${errorCode}); falling back safely.`,
        });

        if (input.provider.isLlm) {
          return await runDeterministicFallback(errorCode, "fallback_after_provider_error");
        }
        return {
          status: "failed",
          terminationReason: "execution_error",
          configuredProvider: input.provider.mode,
          authoritativeProvider: input.provider.mode,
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
        message:
          turnResult.kind === "tool_calls"
            ? `Model requested ${turnResult.toolCalls.length} tool call(s): ${turnResult.toolCalls
                .map((tc) => tc.name || "(empty)")
                .join(", ")}.`
            : "Provider returned final investigation response.",
      });

      if (turnResult.kind === "final_report") {
        if (!input.provider.isLlm) {
          const report = buildDeterministicIncidentReport({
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
          errorCode: validated.reason,
          providerOutcome: "report_validation_failed",
          terminationReason: null,
          message: `Final model report rejected by claim/evidence validator (${validated.reason}).`,
        });

        return await runDeterministicFallback(validated.reason, "fallback_after_validation_error");
      }

      // Handle tool calls within parallel and total budgets
      const requestedBatch = turnResult.toolCalls.slice(0, input.budget.maxParallelTools);
      const acceptedCallsForHistory: Array<{
        id: string;
        name: string;
        arguments: Record<string, unknown>;
      }> = [];
      const toolResponseMessages: AgentMessage[] = [];
      let executedInThisTurn = 0;

      for (const call of requestedBatch) {
        if (!(await checkAuthorized())) {
          toolCallsRejected += 1;
          input.telemetry?.recordToolRejected();
          return buildRevokedOutput(
            `Denied privileged tool ${call.name || "unknown"} because operator authorization was revoked.`,
            call.name || "unknown",
          );
        }
        if (await checkCancelled()) {
          return buildCancelledOutput("Investigation was cancelled before executing tool call.");
        }
        if (toolCallsExecuted >= input.budget.maxToolCalls) {
          toolCallsRejected += 1;
          input.telemetry?.recordToolRejected();
          addTrace({
            iteration: iterationsUsed,
            kind: "tool_rejected",
            toolName: call.name || "unknown",
            sanitizedArgs: null,
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: 0,
            outcome: "rejected",
            evidenceIds: [],
            errorCode: "tool_budget_exhausted",
            providerOutcome: null,
            terminationReason: null,
            message: "Tool call rejected because maximum total tool-call budget was reached.",
          });
          toolResponseMessages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name || "unknown",
            content: JSON.stringify({
              error: "tool_budget_exhausted",
              message:
                "Tool call budget reached. Finalize the incident report with collected evidence.",
            }),
          });
          continue;
        }

        const signature = stableCallSignature(call.name, call.arguments);
        const priorCount = seenCallSignatures.get(signature) ?? 0;
        if (priorCount >= 1) {
          duplicateToolCallsSkipped += 1;
          addTrace({
            iteration: iterationsUsed,
            kind: "tool_rejected",
            toolName: call.name || "unknown",
            sanitizedArgs: null,
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: 0,
            outcome: "skipped_duplicate",
            evidenceIds: [],
            errorCode: "duplicate_tool_call",
            providerOutcome: null,
            terminationReason: null,
            message: `Skipped repeated identical tool call for ${call.name}.`,
          });
          toolResponseMessages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name || "unknown",
            content: JSON.stringify({
              error: "duplicate_tool_call",
              message:
                "Identical tool call was already executed. Select a different diagnostic tool or finalize the JSON report.",
            }),
          });
          continue;
        }

        const callStarted = Date.now();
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
            `Discarded late tool output for ${call.name || "unknown"} because operator authorization was revoked.`,
            call.name || "unknown",
          );
        }
        if (await checkCancelled()) {
          return buildCancelledOutput("Investigation was cancelled during tool execution.");
        }

        if (outcome.ok) {
          seenCallSignatures.set(signature, priorCount + 1);
          toolCallsExecuted += 1;
          executedInThisTurn += 1;
          input.telemetry?.recordToolExecuted();
          evidence.push(outcome.evidence);
          acceptedCallsForHistory.push({
            id: call.id,
            name: outcome.evidence.toolName,
            arguments: outcome.sanitizedArgs,
          });
          const bounded = truncateUtf8Json(outcome.evidence, input.budget.maxToolOutputBytes);
          toolResponseMessages.push({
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
            startedAt: new Date(callStarted).toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: outcome.durationMs,
            outcome: "ok",
            evidenceIds: [outcome.evidence.id],
            errorCode: null,
            providerOutcome: null,
            terminationReason: null,
            message: outcome.evidence.summary.slice(0, 280),
          });
        } else {
          toolCallsRejected += 1;
          input.telemetry?.recordToolRejected();
          addTrace({
            iteration: iterationsUsed,
            kind: "tool_rejected",
            toolName: call.name || "unknown",
            sanitizedArgs: outcome.sanitizedArgs,
            startedAt: new Date(callStarted).toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: outcome.durationMs,
            outcome: outcome.errorCode === "cancelled" ? "cancelled" : "rejected",
            evidenceIds: [],
            errorCode: outcome.errorCode,
            providerOutcome: null,
            terminationReason: null,
            message: outcome.message.slice(0, 280),
          });
          toolResponseMessages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name || "unknown",
            content: JSON.stringify({
              error: outcome.errorCode,
              message: outcome.message,
            }),
          });
        }
      }

      messages.push({
        role: "assistant",
        content: "",
        toolCalls:
          acceptedCallsForHistory.length > 0
            ? acceptedCallsForHistory
            : requestedBatch.map((tc) => ({
                id: tc.id,
                name: tc.name || "unknown",
                arguments:
                  tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
                    ? (tc.arguments as Record<string, unknown>)
                    : {},
              })),
      });
      messages.push(...toolResponseMessages);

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
        toolCallsExecuted >= input.budget.maxToolCalls &&
        iterationsUsed < input.budget.maxIterations
      ) {
        messages.push({
          role: "user",
          content:
            "Tool-call budget is now exhausted. Do not request more tools; return the final JSON incident report based solely on the collected evidence.",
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
        authoritativeProvider: input.provider.mode,
        model: lastModel,
        isLlmGenerated: false,
        fallbackUsed: false,
        fallbackReason: null,
        usage: buildUsage(),
        report:
          evidence.length > 0
            ? buildDeterministicIncidentReport({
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
              })
            : null,
        evidence,
        trace,
      };
    }

    if (await checkCancelled()) {
      return {
        status: "cancelled",
        terminationReason: "cancelled",
        configuredProvider: input.provider.mode,
        authoritativeProvider: input.provider.mode,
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

    // Iteration budget exhausted
    if (input.provider.isLlm) {
      return await runDeterministicFallback(
        "iteration_budget_exhausted",
        "fallback_after_budget_exhausted",
      );
    }

    const report = buildDeterministicIncidentReport({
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
