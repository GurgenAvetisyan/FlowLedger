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

const openAiChatResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional(),
      total_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

export interface OpenAiCompatibleProviderOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  requestTimeoutMs: number;
  maxOutputTokens: number;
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

export class OpenAiCompatibleInsightsProvider implements FinancialInsightsProvider {
  readonly mode = "openai_compatible" as const;
  readonly model: string;
  private readonly chatEndpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: OpenAiCompatibleProviderOptions) {
    this.model = options.model;
    const base = options.baseUrl.replace(/\/+$/u, "");
    this.chatEndpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    // Cloud endpoints are validated at startup without polling external paid APIs on health probes.
    return {
      available: Boolean(this.options.baseUrl && this.options.model && this.options.apiKey),
      reason: null,
    };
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
          providerMode: "openai_compatible",
          model: this.model,
        },
        fallbackUsed: false,
        fallbackReason: null,
        validationFailureReason: null,
      };
    }

    return this.executeCompletion(
      context,
      buildOverviewPrompt(context),
      () =>
        this.options.rulesFallback.buildOverview(
          context,
          "openai_compatible",
          true,
          "openai_compatible_fallback",
        ),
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
        "openai_compatible",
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

    return this.executeCompletion(
      context,
      buildQuestionPrompt(context, question),
      () =>
        this.options.rulesFallback.buildQuestionAnswer(
          context,
          question,
          "openai_compatible",
          true,
          "openai_compatible_fallback",
        ),
      categoryForIntent(intent),
      signal,
    );
  }

  private async executeCompletion(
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
          const response = await this.fetchFn(this.chatEndpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.options.apiKey}`,
            },
            signal: mergedSignal,
            body: JSON.stringify({
              model: this.model,
              messages,
              temperature: 0,
              max_tokens: this.options.maxOutputTokens,
              response_format: {
                type: "json_schema",
                json_schema: {
                  name: "financial_insights_response",
                  strict: true,
                  schema: LLM_OUTPUT_JSON_SCHEMA,
                },
              },
            }),
          });

          if (!response.ok) {
            return this.fallbackOutcome(buildFallback, `provider_http_${response.status}`);
          }

          const rawBody = await readBoundedText(response, MAX_RESPONSE_BODY_BYTES);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawBody);
          } catch {
            return this.fallbackOutcome(
              buildFallback,
              "provider_invalid_json_envelope",
              "malformed_json",
            );
          }

          const envelope = openAiChatResponseSchema.safeParse(parsedJson);
          if (!envelope.success) {
            return this.fallbackOutcome(
              buildFallback,
              "provider_invalid_response_envelope",
              "schema_validation_failed",
            );
          }

          const content = envelope.data.choices[0]?.message.content;
          if (!content) {
            return this.fallbackOutcome(buildFallback, "provider_empty_content", "malformed_json");
          }

          const usage = envelope.data.usage
            ? {
                promptTokens: envelope.data.usage.prompt_tokens ?? null,
                completionTokens: envelope.data.usage.completion_tokens ?? null,
                totalTokens: envelope.data.usage.total_tokens ?? null,
              }
            : null;

          const grounded = validateAndGroundLlmOutput(content, {
            context,
            providerMode: "openai_compatible",
            model: this.model,
            expectedCategory,
            usage,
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
        return this.fallbackOutcome(buildFallback, "provider_timeout");
      }
      return this.fallbackOutcome(buildFallback, "provider_unavailable");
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
