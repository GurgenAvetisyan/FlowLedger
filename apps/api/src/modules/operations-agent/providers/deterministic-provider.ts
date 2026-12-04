import type { OperationalRunbookId } from "@flowledger/shared";
import type {
  AgentMessage,
  AgentProviderTurnResult,
  AgentToolCallRequest,
  AgentToolDescriptor,
  OperationsAgentProvider,
} from "../types.js";

function extractQuestion(messages: readonly AgentMessage[]): string {
  const userMsg = messages.find((m) => m.role === "user");
  if (!userMsg) return "";
  const match = userMsg.content.match(
    /<untrusted_operator_question>\n([\s\S]*?)\n<\/untrusted_operator_question>/i,
  );
  return (match?.[1] ?? userMsg.content).toLowerCase();
}

function collectedToolNames(messages: readonly AgentMessage[]): Set<string> {
  const set = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "tool") set.add(msg.toolName);
  }
  return set;
}

function parseLatestToolData(
  messages: readonly AgentMessage[],
  toolName: string,
): Record<string, unknown> | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "tool" || msg.toolName !== toolName) continue;
    const match = msg.content.match(
      /<untrusted_tool_observation[^>]*>\n([\s\S]*?)\n<\/untrusted_tool_observation>/,
    );
    if (!match?.[1]) continue;
    try {
      const parsed = JSON.parse(match[1]) as { data?: Record<string, unknown> };
      return parsed.data ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Deterministic runbook-driven investigation planner.
 * Executes real registered diagnostic tools dynamically in bounded steps based on
 * the operator's question and previously collected observations without calling an LLM.
 */
export class DeterministicOperationsProvider implements OperationsAgentProvider {
  readonly mode = "rules" as const;
  readonly model = null;
  readonly isLlm = false;

  async nextTurn(input: {
    messages: AgentMessage[];
    tools: AgentToolDescriptor[];
    signal: AbortSignal;
    iteration: number;
    maxResponseBytes: number;
  }): Promise<AgentProviderTurnResult> {
    const started = Date.now();
    const q = extractQuestion(input.messages);
    const done = collectedToolNames(input.messages);
    const allowed = new Set(input.tools.map((t) => t.name));

    const calls: AgentToolCallRequest[] = [];
    const pushCall = (name: string, args: Record<string, unknown>) => {
      if (!allowed.has(name as never)) return;
      if (done.has(name)) return;
      calls.push({
        id: `det_${input.iteration}_${calls.length + 1}`,
        name,
        arguments: args,
      });
    };

    // Iteration 1: choose initial diagnostic probes based on question intent
    if (input.iteration === 1) {
      if (/(?:reconcil|backlog|delay|queue|job|worker|pending|stuck)/i.test(q)) {
        pushCall("get_queue_metrics", { queue: "all" });
        pushCall("get_service_health", {});
      } else if (/(?:database|postgres|sql|pool|db)/i.test(q)) {
        pushCall("get_database_health", {});
        pushCall("get_service_health", {});
      } else if (/(?:provider|stripe|crypto|anvil|rpc|ollama|llm|ai)/i.test(q)) {
        pushCall("get_provider_status", { provider: "all" });
        pushCall("get_service_health", {});
      } else if (/(?:deploy|version|commit|release|readiness|uptime)/i.test(q)) {
        pushCall("get_deployment_info", {});
        pushCall("get_service_health", {});
      } else if (/(?:error|fail|crash|exception|incident)/i.test(q)) {
        pushCall("get_recent_errors", { window: "24h", limit: 10 });
        pushCall("get_service_health", {});
      } else {
        pushCall("get_service_health", {});
        pushCall("get_queue_metrics", { queue: "all" });
      }
      if (calls.length > 0) {
        return {
          kind: "tool_calls",
          toolCalls: calls.slice(0, 2),
          latencyMs: Date.now() - started,
          model: null,
          providerOutcome: "deterministic_plan_step_1",
        };
      }
    }

    // Iteration 2: adapt follow-up tool calls based on collected evidence + question
    if (input.iteration === 2) {
      const sh = parseLatestToolData(input.messages, "get_service_health");
      const qm = parseLatestToolData(input.messages, "get_queue_metrics");
      const totalWaiting = typeof qm?.totalWaiting === "number" ? qm.totalWaiting : 0;
      const totalFailed = typeof qm?.totalFailed === "number" ? qm.totalFailed : 0;

      if (sh?.postgres === "unavailable") {
        pushCall("get_database_health", {});
        pushCall("get_recent_errors", { window: "24h", limit: 10 });
      } else if (
        totalWaiting > 0 ||
        totalFailed > 0 ||
        /(?:reconcil|backlog|delay|payment|fee|crypto)/i.test(q)
      ) {
        pushCall("get_payment_metrics", { window: "24h" });
        pushCall("get_provider_status", { provider: "all" });
      } else {
        pushCall("get_payment_metrics", { window: "24h" });
        pushCall("get_recent_errors", { window: "24h", limit: 10 });
      }

      if (calls.length > 0) {
        return {
          kind: "tool_calls",
          toolCalls: calls.slice(0, 2),
          latencyMs: Date.now() - started,
          model: null,
          providerOutcome: "deterministic_plan_step_2",
        };
      }
    }

    // Iteration 3: collect remaining error summary and relevant operational runbook
    if (input.iteration === 3) {
      if (!done.has("get_recent_errors")) {
        pushCall("get_recent_errors", { window: "24h", limit: 10 });
      }
      const sh = parseLatestToolData(input.messages, "get_service_health");
      const qm = parseLatestToolData(input.messages, "get_queue_metrics");
      const pm = parseLatestToolData(input.messages, "get_payment_metrics");
      const pr = parseLatestToolData(input.messages, "get_provider_status");
      const worker = (sh?.worker as Record<string, unknown> | undefined) ?? undefined;
      const providers =
        (pr?.providers as Record<string, Record<string, unknown>> | undefined) ?? undefined;

      let runbookId: OperationalRunbookId | null = null;
      if (sh?.postgres === "unavailable") {
        runbookId = "postgresql_connectivity_failure";
      } else if (sh?.redis === "unavailable") {
        runbookId = "redis_connectivity_failure";
      } else if (worker?.status === "degraded" || worker?.status === "unavailable") {
        runbookId = "stale_worker_health";
      } else if (providers?.local_crypto?.status === "unavailable") {
        runbookId = "blockchain_rpc_failure";
      } else if (providers?.stripe_test?.status === "unavailable") {
        runbookId = "stripe_provider_unavailability";
      } else if (
        providers?.ollama?.status === "unavailable" ||
        providers?.ollama?.status === "degraded"
      ) {
        runbookId = "ai_provider_degradation";
      } else if (typeof qm?.totalFailed === "number" && qm.totalFailed > 0) {
        runbookId = "failed_background_jobs";
      } else if (
        (typeof qm?.totalWaiting === "number" && qm.totalWaiting >= 10) ||
        (typeof pm?.reconciliationRequiredCount === "number" && pm.reconciliationRequiredCount > 0)
      ) {
        runbookId = "payment_reconciliation_backlog";
      }

      if (runbookId) {
        pushCall("get_runbook", { runbookId });
      }

      if (calls.length > 0) {
        return {
          kind: "tool_calls",
          toolCalls: calls.slice(0, 2),
          latencyMs: Date.now() - started,
          model: null,
          providerOutcome: "deterministic_plan_step_3",
        };
      }
    }

    return {
      kind: "final_report",
      rawText: JSON.stringify({ deterministicFinalize: true }),
      latencyMs: Date.now() - started,
      model: null,
      providerOutcome: "deterministic_finalize",
    };
  }

  async checkAvailability(): Promise<"available"> {
    return "available";
  }
}
