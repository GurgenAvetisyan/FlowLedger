import type {
  FinancialContextSnapshot,
  InsightsNarrativeResponse,
  InsightsProviderMode,
  InsightsRecommendationId,
} from "@flowledger/shared";

export const ANALYTICAL_DISCLAIMER =
  "Analytical aid generated from recorded merchant metrics only. Not accounting, investment, tax, or fraud-compliance advice, and cannot execute financial mutations.";

export const RECOMMENDATION_ACTION_TEXT: Record<InsightsRecommendationId, string> = {
  review_pending_payments:
    "Inspect pending and processing transactions in Transactions to confirm checkout completion or expiration.",
  inspect_crypto_investigations:
    "Review local crypto payments flagged for investigation and compare on-chain evidence against payment intents.",
  compare_provider_failures:
    "Compare provider-level success and failure counts to isolate checkout failures before changing configuration.",
  review_fee_reconciliation:
    "Allow pending fee reconciliation jobs to complete before treating known net revenue as final.",
  collect_more_history:
    "Allow at least 7 UTC days of operating activity to accumulate before relying on rolling anomaly baselines.",
  review_revenue_drivers:
    "Review transaction counts, payment methods, and payment links during the selected UTC window.",
  review_volume_spike:
    "Inspect created transactions on the flagged UTC date to confirm expected customer activity.",
  no_immediate_action:
    "No immediate operational anomaly was flagged in this window; continue standard monitoring.",
};

export interface ProviderHealthStatus {
  available: boolean;
  reason: string | null;
}

export interface ProviderGenerationOutcome {
  response: InsightsNarrativeResponse;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  validationFailureReason: string | null;
}

export interface FinancialInsightsProvider {
  readonly mode: InsightsProviderMode;
  readonly model: string | null;
  checkHealth(signal?: AbortSignal): Promise<ProviderHealthStatus>;
  generateOverview(
    context: FinancialContextSnapshot,
    signal?: AbortSignal,
  ): Promise<ProviderGenerationOutcome>;
  answerQuestion(
    context: FinancialContextSnapshot,
    question: string,
    signal?: AbortSignal,
  ): Promise<ProviderGenerationOutcome>;
}

export interface ProviderConcurrencyLimiter {
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export class ConcurrencyLimiter implements ProviderConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException("Operation aborted", "AbortError");
    }
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new DOMException("Operation aborted", "AbortError"));
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(wake);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      next?.();
    }
  }
}
