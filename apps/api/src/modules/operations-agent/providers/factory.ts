import type { AppConfig } from "../../../config.js";
import type { OperationsAgentProvider } from "../types.js";
import { DeterministicOperationsProvider } from "./deterministic-provider.js";
import { OllamaOperationsProvider } from "./ollama-provider.js";
import { OpenAiCompatibleOperationsProvider } from "./openai-provider.js";

export interface OperationsProviderBundle {
  configuredProvider: OperationsAgentProvider;
  fallbackProvider: DeterministicOperationsProvider;
}

export function createOperationsProviderBundle(
  config: AppConfig,
  fetchImpl?: typeof fetch,
): OperationsProviderBundle {
  const fallbackProvider = new DeterministicOperationsProvider();

  if (config.OPERATIONS_AGENT_PROVIDER === "ollama") {
    const baseUrl = config.OLLAMA_BASE_URL;
    const model = config.OPERATIONS_AGENT_MODEL ?? config.OLLAMA_MODEL;
    if (!baseUrl || !model) {
      throw new Error(
        "OLLAMA_BASE_URL and OPERATIONS_AGENT_MODEL/OLLAMA_MODEL are required for ollama mode",
      );
    }
    return {
      configuredProvider: new OllamaOperationsProvider({
        baseUrl,
        model,
        timeoutMs: config.OPERATIONS_AGENT_PROVIDER_TIMEOUT_MS,
        contextTokens: config.INSIGHTS_CONTEXT_TOKENS,
        fetchImpl,
      }),
      fallbackProvider,
    };
  }

  if (config.OPERATIONS_AGENT_PROVIDER === "openai_compatible") {
    const baseUrl = config.OPENAI_COMPATIBLE_BASE_URL;
    const apiKey = config.OPENAI_COMPATIBLE_API_KEY;
    const model = config.OPERATIONS_AGENT_MODEL ?? config.OPENAI_COMPATIBLE_MODEL;
    if (!baseUrl || !apiKey || !model) {
      throw new Error(
        "OPENAI_COMPATIBLE_BASE_URL, OPENAI_COMPATIBLE_API_KEY, and model are required for openai_compatible mode",
      );
    }
    return {
      configuredProvider: new OpenAiCompatibleOperationsProvider({
        baseUrl,
        apiKey,
        model,
        timeoutMs: config.OPERATIONS_AGENT_PROVIDER_TIMEOUT_MS,
        fetchImpl,
      }),
      fallbackProvider,
    };
  }

  return {
    configuredProvider: fallbackProvider,
    fallbackProvider,
  };
}
