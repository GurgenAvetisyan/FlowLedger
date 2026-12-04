import type { ProviderErrorCode } from "../payment-providers/types.js";

export type ReconciliationFailureKind = "transient" | "permanent" | "unconfigured";

export interface ProviderRetryPolicy {
  readonly maxTransientAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxPermanentAttempts: number;
  readonly permanentCooldownMs: number;
  readonly unconfiguredCooldownMs: number;
}

export interface SessionRetryState {
  readonly checkoutSessionId: string;
  readonly provider: string;
  readonly kind: ReconciliationFailureKind;
  readonly attempts: number;
  readonly lastErrorCode: ProviderErrorCode;
  readonly lastAttemptAtMs: number;
  readonly nextRetryAtMs: number;
  readonly quarantined: boolean;
}

export interface RetrySkipDecision {
  readonly skip: boolean;
  readonly reason?: "cooling_down" | "quarantined";
  readonly nextRetryAt?: Date;
}

export interface RetryRecordOutcome {
  readonly attempts: number;
  readonly quarantined: boolean;
  readonly escalatedToManualReview: boolean;
  readonly nextRetryAt: Date;
}

export interface RetryDiagnosticsSnapshot {
  readonly trackedSessions: number;
  readonly quarantinedSessions: number;
  readonly coolingDownSessions: number;
  readonly byProvider: Record<
    string,
    {
      tracked: number;
      quarantined: number;
      coolingDown: number;
      errorCodes: Record<string, number>;
    }
  >;
}

const DEFAULT_PROVIDER_POLICIES: Readonly<Record<string, ProviderRetryPolicy>> = {
  local_simulator: {
    maxTransientAttempts: 5,
    baseDelayMs: 10_000,
    maxDelayMs: 300_000,
    maxPermanentAttempts: 2,
    permanentCooldownMs: 3_600_000,
    unconfiguredCooldownMs: 1_800_000,
  },
  local_crypto: {
    maxTransientAttempts: 6,
    baseDelayMs: 15_000,
    maxDelayMs: 300_000,
    maxPermanentAttempts: 2,
    permanentCooldownMs: 3_600_000,
    unconfiguredCooldownMs: 1_800_000,
  },
  stripe_test: {
    maxTransientAttempts: 6,
    baseDelayMs: 15_000,
    maxDelayMs: 600_000,
    maxPermanentAttempts: 2,
    permanentCooldownMs: 3_600_000,
    unconfiguredCooldownMs: 1_800_000,
  },
};

const FALLBACK_POLICY: ProviderRetryPolicy = {
  maxTransientAttempts: 5,
  baseDelayMs: 15_000,
  maxDelayMs: 300_000,
  maxPermanentAttempts: 2,
  permanentCooldownMs: 3_600_000,
  unconfiguredCooldownMs: 1_800_000,
};

/**
 * Bounded per-session retry, exponential backoff, and poison-session quarantine
 * tracker for multi-provider reconciliation sweeps.
 *
 * Isolates failing or permanently incompatible sessions so they cannot starve
 * healthy reconciliation work across providers.
 */
export class ReconciliationRetryTracker {
  private readonly entries = new Map<string, SessionRetryState>();
  private readonly policies: Readonly<Record<string, ProviderRetryPolicy>>;

  constructor(policyOverrides?: Readonly<Record<string, Partial<ProviderRetryPolicy>>>) {
    const merged: Record<string, ProviderRetryPolicy> = { ...DEFAULT_PROVIDER_POLICIES };
    if (policyOverrides) {
      for (const [provider, override] of Object.entries(policyOverrides)) {
        const base = merged[provider] ?? FALLBACK_POLICY;
        merged[provider] = { ...base, ...override };
      }
    }
    this.policies = merged;
  }

  policyFor(provider: string): ProviderRetryPolicy {
    return this.policies[provider] ?? FALLBACK_POLICY;
  }

  shouldSkip(checkoutSessionId: string, now = new Date()): RetrySkipDecision {
    const state = this.entries.get(checkoutSessionId);
    if (!state) return { skip: false };
    if (now.getTime() < state.nextRetryAtMs) {
      return {
        skip: true,
        reason: state.quarantined ? "quarantined" : "cooling_down",
        nextRetryAt: new Date(state.nextRetryAtMs),
      };
    }
    return { skip: false };
  }

  getSkippedSessionIds(now = new Date()): Set<string> {
    const nowMs = now.getTime();
    const skipped = new Set<string>();
    for (const [id, state] of this.entries.entries()) {
      if (nowMs < state.nextRetryAtMs) {
        skipped.add(id);
      }
    }
    return skipped;
  }

  recordSuccess(checkoutSessionId: string): void {
    this.entries.delete(checkoutSessionId);
  }

  recordFailure(
    checkoutSessionId: string,
    provider: string,
    kind: ReconciliationFailureKind,
    code: ProviderErrorCode,
    now = new Date(),
  ): RetryRecordOutcome {
    const policy = this.policyFor(provider);
    const previous = this.entries.get(checkoutSessionId);
    const attempts = previous && previous.kind === kind ? previous.attempts + 1 : 1;
    const nowMs = now.getTime();

    let delayMs: number;
    let quarantined = false;
    let escalatedToManualReview = false;

    if (kind === "unconfigured") {
      delayMs = policy.unconfiguredCooldownMs;
      quarantined = true;
      escalatedToManualReview = attempts === 1;
    } else if (kind === "permanent") {
      if (attempts >= policy.maxPermanentAttempts) {
        delayMs = policy.permanentCooldownMs;
        quarantined = true;
        escalatedToManualReview = true;
      } else {
        // Bounded retry still within ceiling: no immediate cooldown block so a
        // follow-up verification sweep can confirm incompatibility before parking.
        delayMs = 0;
        quarantined = false;
        escalatedToManualReview = true;
      }
    } else {
      // Transient error: exponential backoff up to maxDelayMs, bounded by maxTransientAttempts.
      const exponent = Math.min(attempts - 1, 10);
      delayMs = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
      if (attempts >= policy.maxTransientAttempts) {
        quarantined = true;
        escalatedToManualReview = true;
        delayMs = Math.max(delayMs, policy.maxDelayMs);
      }
    }

    const nextRetryAtMs = nowMs + delayMs;
    this.entries.set(checkoutSessionId, {
      checkoutSessionId,
      provider,
      kind,
      attempts,
      lastErrorCode: code,
      lastAttemptAtMs: nowMs,
      nextRetryAtMs,
      quarantined,
    });

    return {
      attempts,
      quarantined,
      escalatedToManualReview,
      nextRetryAt: new Date(nextRetryAtMs),
    };
  }

  getState(checkoutSessionId: string): SessionRetryState | undefined {
    return this.entries.get(checkoutSessionId);
  }

  clear(checkoutSessionId?: string): void {
    if (checkoutSessionId) {
      this.entries.delete(checkoutSessionId);
    } else {
      this.entries.clear();
    }
  }

  getDiagnostics(now = new Date()): RetryDiagnosticsSnapshot {
    const nowMs = now.getTime();
    let quarantinedSessions = 0;
    let coolingDownSessions = 0;
    const byProvider: RetryDiagnosticsSnapshot["byProvider"] = {};

    for (const entry of this.entries.values()) {
      const bucket = (byProvider[entry.provider] ??= {
        tracked: 0,
        quarantined: 0,
        coolingDown: 0,
        errorCodes: {},
      });
      bucket.tracked += 1;
      bucket.errorCodes[entry.lastErrorCode] = (bucket.errorCodes[entry.lastErrorCode] ?? 0) + 1;
      if (entry.quarantined) {
        quarantinedSessions += 1;
        bucket.quarantined += 1;
      } else if (nowMs < entry.nextRetryAtMs) {
        coolingDownSessions += 1;
        bucket.coolingDown += 1;
      }
    }

    return {
      trackedSessions: this.entries.size,
      quarantinedSessions,
      coolingDownSessions,
      byProvider,
    };
  }
}
