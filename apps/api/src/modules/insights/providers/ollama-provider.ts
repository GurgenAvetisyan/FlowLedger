import type { FinancialContextSnapshot } from "@flowledger/shared";
import { z } from "zod";
import { validateAndGroundLlmOutput } from "./grounding.js";
import { buildOverviewPrompt, buildQuestionPrompt, LLM_OUTPUT_JSON_SCHEMA } from "./prompt.js";
import {
  categoryForIntent,
  classifyFinancialQuestion,
  type AnsweredNarrativeCategory,
} from "./question-classifier.js";
import {
  ConcurrencyLimitExceededError,
  DistributedLimiterUnavailableError,
} from "../distributed-limiter.js";
import type { RulesInsightsProvider } from "./rules-provider.js";
import type {
  FinancialInsightsProvider,
  ProviderConcurrencyLimiter,
  ProviderGenerationOutcome,
  ProviderHealthStatus,
} from "./types.js";

const MAX_RESPONSE_BODY_BYTES = 65_536;

const ollamaTagsResponseSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().optional(),
        model: z.string().optional(),
      }),
    )
    .default([]),
});

const ollamaChatResponseSchema = z.object({
  message: z.object({
    role: z.string().optional(),
    content: z.string(),
  }),
  done: z.boolean().optional(),
  prompt_eval_count: z.number().int().nonnegative().optional(),
  eval_count: z.number().int().nonnegative().optional(),
});

export interface OllamaProviderOptions {
  baseUrl: string;
  model: string;
  requestTimeoutMs: number;
  maxOutputTokens: number;
  contextTokens: number;
  limiter: ProviderConcurrencyLimiter;
  rulesFallback: RulesInsightsProvider;
  now?: () => Date;
  fetchFn?: typeof fetch;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return response.text();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Response exceeded maximum byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function modelMatches(entryName: string | undefined, targetModel: string): boolean {
  if (!entryName) return false;
  if (entryName === targetModel) return true;
  if (!targetModel.includes(":") && entryName === `${targetModel}:latest`) return true;
  return false;
}

export class OllamaInsightsProvider implements FinancialInsightsProvider {
  readonly mode = "ollama" as const;
  readonly model: string;
  private readonly normalizedBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: OllamaProviderOptions) {
    this.model = options.model;
    this.normalizedBaseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealthStatus> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(this.options.requestTimeoutMs, 4_000),
    );
    const mergedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const response = await this.fetchFn(`${this.normalizedBaseUrl}/api/tags`, {
        method: "GET",
        signal: mergedSignal,
      });
      if (!response.ok) {
        return { available: false, reason: `http_${response.status}` };
      }
      const rawText = await readBoundedText(response, MAX_RESPONSE_BODY_BYTES);
      const parsed = ollamaTagsResponseSchema.safeParse(JSON.parse(rawText));
      if (!parsed.success) {
        return { available: false, reason: "invalid_tags_response" };
      }
      const installed = parsed.data.models.some(
        (m) => modelMatches(m.name, this.model) || modelMatches(m.model, this.model),
      );
      if (!installed) {
        return { available: false, reason: "model_not_found" };
      }
      return { available: true, reason: null };
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return { available: false, reason: "healthcheck_timeout" };
      }
      return { available: false, reason: "provider_unreachable" };
    } finally {
      clearTimeout(timeout);
    }
  }

  async generateOverview(
    context: FinancialContextSnapshot,
    signal?: AbortSignal,
  ): Promise<ProviderGenerationOutcome> {
    if (context.analysis.isEmptyDataset) {
      const outcome = await this.options.rulesFallback.generateOverview(context);
      return {
        response: {
          ...outcome.response,
          providerMode: "ollama",
          model: this.model,
        },
        fallbackUsed: false,
        fallbackReason: null,
        validationFailureReason: null,
      };
    }

    return this.executeChat(
      context,
      buildOverviewPrompt(context),
      () => this.options.rulesFallback.buildOverview(context, "ollama", true, "ollama_fallback"),
      "revenue_overview",
      signal,
    );
  }

  async answerQuestion(
    context: FinancialContextSnapshot,
    question: string,
    signal?: AbortSignal,
  ): Promise<ProviderGenerationOutcome> {
    const intent = classifyFinancialQuestion(question);
    if (
      intent.kind === "blocked_injection" ||
      intent.kind === "blocked_cross_tenant" ||
      intent.kind === "blocked_mutation" ||
      intent.kind === "blocked_out_of_scope" ||
      intent.kind === "unsupported" ||
      // Empty datasets are answered deterministically; no model request is made.
      context.analysis.isEmptyDataset
    ) {
      const rules = this.options.rulesFallback.buildQuestionAnswer(
        context,
        question,
        "ollama",
        false,
        null,
      );
      return {
        response: rules,
        fallbackUsed: false,
        fallbackReason: null,
        validationFailureReason: null,
      };
    }

    return this.executeChat(
      context,
      buildQuestionPrompt(context, question),
      () =>
        this.options.rulesFallback.buildQuestionAnswer(
          context,
          question,
          "ollama",
          true,
          "ollama_fallback",
        ),
      categoryForIntent(intent),
      signal,
    );
  }

  private async executeChat(
    context: FinancialContextSnapshot,
    messages: ReturnType<typeof buildOverviewPrompt>,
    buildFallback: () => ProviderGenerationOutcome["response"],
    expectedCategory: AnsweredNarrativeCategory,
    signal?: AbortSignal,
  ): Promise<ProviderGenerationOutcome> {
    try {
      return await this.options.limiter.run(async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);
        const mergedSignal = signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal;

        try {
          const response = await this.fetchFn(`${this.normalizedBaseUrl}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: mergedSignal,
            body: JSON.stringify({
              model: this.model,
              messages,
              stream: false,
              format: LLM_OUTPUT_JSON_SCHEMA,
              options: {
                temperature: 0,
                num_ctx: this.options.contextTokens,
                num_predict: this.options.maxOutputTokens,
              },
              keep_alive: "5m",
            }),
          });

          if (!response.ok) {
            return this.fallbackOutcome(buildFallback, `ollama_http_${response.status}`);
          }

          const rawBody = await readBoundedText(response, MAX_RESPONSE_BODY_BYTES);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawBody);
          } catch {
            return this.fallbackOutcome(
              buildFallback,
              "ollama_invalid_json_envelope",
              "malformed_json",
            );
          }

          const envelope = ollamaChatResponseSchema.safeParse(parsedJson);
          if (!envelope.success) {
            return this.fallbackOutcome(
              buildFallback,
              "ollama_invalid_response_envelope",
              "schema_validation_failed",
            );
          }

          const promptTokens = envelope.data.prompt_eval_count ?? null;
          const completionTokens = envelope.data.eval_count ?? null;
          const totalTokens =
            promptTokens !== null && completionTokens !== null
              ? promptTokens + completionTokens
              : null;

          const grounded = validateAndGroundLlmOutput(envelope.data.message.content, {
            context,
            providerMode: "ollama",
            model: this.model,
            expectedCategory,
            usage:
              promptTokens !== null || completionTokens !== null
                ? { promptTokens, completionTokens, totalTokens }
                : null,
            now: this.now(),
          });

          if (!grounded.ok) {
            return this.fallbackOutcome(
              buildFallback,
              `grounding_${grounded.reason}`,
              grounded.reason,
            );
          }

          return {
            response: grounded.response,
            fallbackUsed: false,
            fallbackReason: null,
            validationFailureReason: null,
          };
        } finally {
          clearTimeout(timeout);
        }
      }, signal);
    } catch (error) {
      if (error instanceof DistributedLimiterUnavailableError) {
        return this.fallbackOutcome(buildFallback, "distributed_limiter_unavailable");
      }
      if (error instanceof ConcurrencyLimitExceededError) {
        return this.fallbackOutcome(buildFallback, "concurrency_limit_exceeded");
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        if (signal?.aborted) {
          throw error;
        }
        return this.fallbackOutcome(buildFallback, "ollama_timeout");
      }
      return this.fallbackOutcome(buildFallback, "ollama_unavailable");
    }
  }

  private fallbackOutcome(
    buildFallback: () => ProviderGenerationOutcome["response"],
    fallbackReason: string,
    validationFailureReason: string | null = null,
  ): ProviderGenerationOutcome {
    const response = buildFallback();
    return {
      response: {
        ...response,
        fallbackUsed: true,
        fallbackReason,
        model: this.model,
      },
      fallbackUsed: true,
      fallbackReason,
      validationFailureReason,
    };
  }
}
