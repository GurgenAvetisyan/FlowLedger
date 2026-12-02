import type {
  AgentMessage,
  AgentProviderTurnResult,
  AgentToolCallRequest,
  AgentToolDescriptor,
  OperationsAgentProvider,
} from "../types.js";

export interface OllamaAgentProviderConfig {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  contextTokens?: number;
  fetchImpl?: typeof fetch;
}

interface OllamaChatToolCall {
  id?: string;
  function?: {
    name?: string;
    arguments?: unknown;
  };
}

interface OllamaChatResponse {
  model?: string;
  message?: {
    role?: string;
    content?: string;
    tool_calls?: OllamaChatToolCall[];
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("PROVIDER_RESPONSE_TOO_LARGE");
    }
    return text;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("PROVIDER_RESPONSE_TOO_LARGE");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function toOllamaMessages(messages: readonly AgentMessage[]): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: msg.content,
        tool_calls: msg.toolCalls.map((tc) => ({
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        })),
      };
    }
    if (msg.role === "tool") {
      return {
        role: "tool",
        tool_name: msg.toolName,
        content: msg.content,
      };
    }
    return {
      role: msg.role,
      content: msg.content,
    };
  });
}

function parseToolCallArguments(raw: unknown): unknown {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw ?? {};
}

export class OllamaOperationsProvider implements OperationsAgentProvider {
  readonly mode = "ollama" as const;
  readonly isLlm = true;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly contextTokens: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: OllamaAgentProviderConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.model = config.model;
    this.timeoutMs = config.timeoutMs;
    this.contextTokens = config.contextTokens ?? 4_096;
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  async nextTurn(input: {
    messages: AgentMessage[];
    tools: AgentToolDescriptor[];
    signal: AbortSignal;
    iteration: number;
    maxResponseBytes: number;
  }): Promise<AgentProviderTurnResult> {
    const started = Date.now();
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    input.signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      // Ollama local endpoint: explicitly omit any Authorization header.
      const response = await this.fetchFn(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          stream: false,
          messages: toOllamaMessages(input.messages),
          tools: input.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
          options: {
            temperature: 0,
            num_ctx: this.contextTokens,
            num_predict: 900,
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`OLLAMA_HTTP_${response.status}`);
      }

      const rawBody = await readBoundedText(response, input.maxResponseBytes);
      let parsed: OllamaChatResponse;
      try {
        parsed = JSON.parse(rawBody) as OllamaChatResponse;
      } catch {
        throw new Error("OLLAMA_MALFORMED_JSON");
      }

      const latencyMs = Date.now() - started;
      const toolCallsRaw = parsed.message?.tool_calls;
      if (Array.isArray(toolCallsRaw) && toolCallsRaw.length > 0) {
        const toolCalls: AgentToolCallRequest[] = toolCallsRaw.map((tc, index) => ({
          id:
            tc.id && tc.id.trim().length > 0 ? tc.id : `ollama_tc_${input.iteration}_${index + 1}`,
          name: typeof tc.function?.name === "string" ? tc.function.name : "",
          arguments: parseToolCallArguments(tc.function?.arguments),
        }));
        return {
          kind: "tool_calls",
          toolCalls,
          latencyMs,
          model: parsed.model ?? this.model,
          providerOutcome: "ollama_tool_calls",
        };
      }

      const content = parsed.message?.content ?? "";
      return {
        kind: "final_report",
        rawText: content,
        latencyMs,
        model: parsed.model ?? this.model,
        providerOutcome: "ollama_final_response",
      };
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onParentAbort);
    }
  }

  async checkAvailability(
    signal: AbortSignal,
  ): Promise<"available" | "degraded" | "unavailable" | "not_checked"> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/tags`, {
        method: "GET",
        signal: controller.signal,
      });
      if (!res.ok) return "unavailable";
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      const installed = (data.models ?? []).some(
        (m) => m.name === this.model || m.name?.startsWith(`${this.model}:`),
      );
      return installed ? "available" : "degraded";
    } catch {
      return "unavailable";
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}
