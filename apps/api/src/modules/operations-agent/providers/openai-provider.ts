import {
  OperationsProviderError,
  type AgentMessage,
  type AgentProviderTurnResult,
  type AgentToolCallRequest,
  type AgentToolDescriptor,
  type OperationsAgentProvider,
} from "../types.js";

export interface OpenAiCompatibleAgentProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

interface OpenAiChatResponse {
  model?: string;
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new OperationsProviderError(
        "provider_response_too_large",
        "Provider response exceeded configured byte limit.",
      );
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
      throw new OperationsProviderError(
        "provider_response_too_large",
        "Provider response exceeded configured byte limit.",
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function toOpenAiMessages(messages: readonly AgentMessage[]): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    if (msg.role === "tool") {
      return {
        role: "tool",
        tool_call_id: msg.toolCallId,
        name: msg.toolName,
        content: msg.content,
      };
    }
    return {
      role: msg.role,
      content: msg.content,
    };
  });
}

export class OpenAiCompatibleOperationsProvider implements OperationsAgentProvider {
  readonly mode = "openai_compatible" as const;
  readonly isLlm = true;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: OpenAiCompatibleAgentProviderConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs;
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  async nextTurn(input: {
    messages: AgentMessage[];
    tools: AgentToolDescriptor[];
    signal: AbortSignal;
    iteration: number;
    maxResponseBytes: number;
    responseSchema?: Record<string, unknown>;
  }): Promise<AgentProviderTurnResult> {
    const started = Date.now();
    const controller = new AbortController();
    let providerTimedOut = false;
    const onParentAbort = () => controller.abort();
    if (input.signal.aborted) {
      controller.abort();
    } else {
      input.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      providerTimedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const hasTools = input.tools.length > 0;
      const useJsonMode = !hasTools && input.responseSchema !== undefined;
      const payload: Record<string, unknown> = {
        model: this.model,
        temperature: 0,
        messages: toOpenAiMessages(input.messages),
        ...(hasTools
          ? {
              tools: input.tools.map((tool) => ({
                type: "function",
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                },
              })),
              tool_choice: "auto",
            }
          : {}),
        ...(useJsonMode ? { response_format: { type: "json_object" } } : {}),
      };

      let response: Response;
      try {
        response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof OperationsProviderError) throw error;
        if (providerTimedOut) {
          throw new OperationsProviderError(
            "provider_request_timeout",
            `OpenAI-compatible request timed out after ${this.timeoutMs}ms.`,
          );
        }
        if (input.signal.aborted) {
          throw new OperationsProviderError(
            "operator_cancelled",
            "OpenAI-compatible request aborted by caller signal.",
          );
        }
        throw new OperationsProviderError(
          "provider_network_error",
          "OpenAI-compatible network request failed.",
        );
      }

      if (!response.ok) {
        throw new OperationsProviderError(
          "provider_http_error",
          `OpenAI-compatible provider returned HTTP ${response.status}.`,
          response.status,
        );
      }

      let rawBody: string;
      try {
        rawBody = await readBoundedText(response, input.maxResponseBytes);
      } catch (error) {
        if (error instanceof OperationsProviderError) throw error;
        if (providerTimedOut) {
          throw new OperationsProviderError(
            "provider_request_timeout",
            `OpenAI-compatible response stream timed out after ${this.timeoutMs}ms.`,
          );
        }
        if (input.signal.aborted) {
          throw new OperationsProviderError(
            "operator_cancelled",
            "OpenAI-compatible response stream aborted by caller signal.",
          );
        }
        throw new OperationsProviderError(
          "provider_network_error",
          "Failed while reading OpenAI-compatible response body.",
        );
      }

      let parsed: OpenAiChatResponse;
      try {
        parsed = JSON.parse(rawBody) as OpenAiChatResponse;
      } catch {
        throw new OperationsProviderError(
          "provider_malformed_response",
          "OpenAI-compatible provider returned malformed JSON payload.",
        );
      }

      const latencyMs = Date.now() - started;
      const message = parsed.choices?.[0]?.message;
      const toolCallsRaw = message?.tool_calls;
      if (hasTools && Array.isArray(toolCallsRaw) && toolCallsRaw.length > 0) {
        const toolCalls: AgentToolCallRequest[] = toolCallsRaw.map((tc, index) => {
          let parsedArgs: unknown = {};
          if (typeof tc.function?.arguments === "string") {
            try {
              parsedArgs = JSON.parse(tc.function.arguments);
            } catch {
              parsedArgs = tc.function.arguments;
            }
          }
          return {
            id: tc.id && tc.id.trim().length > 0 ? tc.id : `oai_tc_${input.iteration}_${index + 1}`,
            name: typeof tc.function?.name === "string" ? tc.function.name : "",
            arguments: parsedArgs,
          };
        });
        return {
          kind: "tool_calls",
          toolCalls,
          latencyMs,
          model: parsed.model ?? this.model,
          providerOutcome: "openai_tool_calls",
        };
      }

      return {
        kind: "final_report",
        rawText: typeof message?.content === "string" ? message.content : "",
        latencyMs,
        model: parsed.model ?? this.model,
        providerOutcome: useJsonMode
          ? "openai_constrained_final_response"
          : "openai_final_response",
      };
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onParentAbort);
    }
  }

  async checkAvailability(): Promise<"not_checked"> {
    // Do not spend paid LLM tokens for passive status checks.
    return "not_checked";
  }
}
