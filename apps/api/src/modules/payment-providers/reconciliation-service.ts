import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  paymentLinks,
  paymentProviderSessions,
  payments,
} from "../../db/schema.js";
import { asProviderRegistry, type ProviderRegistry } from "./registry.js";
import {
  AmbiguousProviderError,
  DefiniteProviderError,
  classifyProviderError,
  isKnownPaymentProviderId,
  type CheckoutProvider,
  type ProviderCheckoutRequest,
  type ProviderErrorCode,
} from "./types.js";
import type { ProviderWebhookService } from "./webhook-service.js";

type Db = Database["db"];
const SAFE_IDEMPOTENCY_RECOVERY_WINDOW_MS = 23 * 60 * 60 * 1_000;

export interface ReconciliationOptions {
  /**
   * When true (default), permanent incompatibilities (such as chain instance mismatch)
   * escalate `payment_provider_sessions.status` to `reconciliation_required` without
   * mutating `payments.status`. Can be disabled in guarded legacy rollout mode.
   */
  readonly escalatePermanentErrors?: boolean;
  /**
   * When true (default), sessions whose original provider is unconfigured escalate to
   * `reconciliation_required` without fabricating a failed or succeeded payment.
   */
  readonly escalateUnconfiguredProviders?: boolean;
}

export interface ReconciliationResult {
  readonly checkoutSessionId: string;
  readonly provider: string;
  readonly status: string;
  readonly outcome:
    | "reconciled"
    | "skipped"
    | "provider_unconfigured"
    | "permanent_incompatibility"
    | "transient_error";
  readonly diagnosticCode: ProviderErrorCode | null;
  readonly retryable: boolean;
  readonly error?: unknown;
}

export class ProviderReconciliationService {
  private readonly registry: ProviderRegistry;
  private readonly escalatePermanentErrors: boolean;
  private readonly escalateUnconfiguredProviders: boolean;
  private readonly inflight = new Map<string, Promise<ReconciliationResult>>();

  constructor(
    private readonly database: Db,
    providerOrRegistry: CheckoutProvider | ProviderRegistry,
    private readonly webhookService: ProviderWebhookService,
    options: ReconciliationOptions = {},
  ) {
    this.registry = asProviderRegistry(providerOrRegistry);
    this.escalatePermanentErrors = options.escalatePermanentErrors ?? true;
    this.escalateUnconfiguredProviders = options.escalateUnconfiguredProviders ?? true;
  }

  /**
   * Reconcile a checkout session using its persisted original provider identity.
   * Concurrent calls for the same `checkoutSessionId` coalesce to a single execution.
   */
  async reconcile(checkoutSessionId: string, now = new Date()): Promise<string> {
    const result = await this.reconcileDetailed(checkoutSessionId, now);
    if (
      (result.outcome === "permanent_incompatibility" || result.outcome === "transient_error") &&
      result.error
    ) {
      throw result.error;
    }
    return result.status;
  }

  /**
   * Provider-aware reconciliation with structured diagnostics for schedulers,
   * retry trackers, and API refresh endpoints.
   */
  async reconcileDetailed(
    checkoutSessionId: string,
    now = new Date(),
  ): Promise<ReconciliationResult> {
    const existing = this.inflight.get(checkoutSessionId);
    if (existing) return existing;

    const promise = this.executeReconcile(checkoutSessionId, now).finally(() => {
      if (this.inflight.get(checkoutSessionId) === promise) {
        this.inflight.delete(checkoutSessionId);
      }
    });
    this.inflight.set(checkoutSessionId, promise);
    return promise;
  }

  private async executeReconcile(
    checkoutSessionId: string,
    now: Date,
  ): Promise<ReconciliationResult> {
    const [row] = await this.database
      .select({
        operation: paymentProviderSessions,
        checkout: checkoutSessions,
        payment: payments,
        link: paymentLinks,
      })
      .from(paymentProviderSessions)
      .innerJoin(
        checkoutSessions,
        eq(checkoutSessions.id, paymentProviderSessions.checkoutSessionId),
      )
      .innerJoin(payments, eq(payments.id, paymentProviderSessions.paymentId))
      .innerJoin(paymentLinks, eq(paymentLinks.id, checkoutSessions.paymentLinkId))
      .where(eq(paymentProviderSessions.checkoutSessionId, checkoutSessionId))
      .limit(1);

    if (!row) {
      throw new DefiniteProviderError("Provider checkout operation not found", "session_not_found");
    }

    const persistedProvider = row.operation.provider;
    const provider = this.registry.get(persistedProvider);
    if (!provider) {
      const code: ProviderErrorCode = isKnownPaymentProviderId(persistedProvider)
        ? "provider_unconfigured"
        : "unknown_provider";
      let nextStatus = row.operation.status;
      // Never fabricate failed or succeeded on payments when a provider is unconfigured.
      if (
        this.escalateUnconfiguredProviders &&
        row.operation.status !== "reconciliation_required" &&
        row.payment.status !== "succeeded" &&
        row.payment.status !== "failed" &&
        row.payment.status !== "expired"
      ) {
        await this.database
          .update(paymentProviderSessions)
          .set({ status: "reconciliation_required", lastAttemptAt: now, updatedAt: now })
          .where(eq(paymentProviderSessions.id, row.operation.id));
        nextStatus = "reconciliation_required";
      }
      return {
        checkoutSessionId,
        provider: persistedProvider,
        status: nextStatus,
        outcome: "provider_unconfigured",
        diagnosticCode: code,
        retryable: false,
      };
    }

    if (row.operation.status === "failed") {
      return {
        checkoutSessionId,
        provider: provider.id,
        status: row.operation.status,
        outcome: "skipped",
        diagnosticCode: null,
        retryable: false,
      };
    }
    if (
      row.operation.status === "expired" &&
      (provider.id !== "local_crypto" ||
        !row.operation.providerSessionId ||
        row.payment.status === "succeeded")
    ) {
      return {
        checkoutSessionId,
        provider: provider.id,
        status: row.operation.status,
        outcome: "skipped",
        diagnosticCode: null,
        retryable: false,
      };
    }

    let providerSessionId = row.operation.providerSessionId;
    if (!providerSessionId) {
      const firstAttemptAt = row.operation.firstAttemptAt ?? row.operation.createdAt;
      const safeToRetry =
        now.getTime() - firstAttemptAt.getTime() <= SAFE_IDEMPOTENCY_RECOVERY_WINDOW_MS &&
        row.checkout.expiresAt > now;
      if (!safeToRetry) {
        await this.database
          .update(paymentProviderSessions)
          .set({ status: "reconciliation_required", lastAttemptAt: now, updatedAt: now })
          .where(eq(paymentProviderSessions.id, row.operation.id));
        return {
          checkoutSessionId,
          provider: provider.id,
          status: "reconciliation_required",
          outcome: "permanent_incompatibility",
          diagnosticCode: "idempotency_window_expired",
          retryable: false,
        };
      }
      const request: ProviderCheckoutRequest = {
        checkoutSessionId: row.checkout.id,
        checkoutToken: row.checkout.publicToken,
        paymentId: row.payment.id,
        merchantId: row.payment.merchantId,
        title: row.link.title,
        amountMinor: row.payment.amountMinor,
        currency: "USD",
        customerEmail: row.checkout.customerEmail,
        expiresAt: row.checkout.expiresAt,
      };
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            checkoutSessionId: request.checkoutSessionId,
            paymentId: request.paymentId,
            merchantId: request.merchantId,
            title: request.title,
            amountMinor: request.amountMinor.toString(),
            currency: request.currency,
            customerEmail: request.customerEmail,
            expiresAt: request.expiresAt.toISOString(),
          }),
        )
        .digest("hex");
      if (fingerprint !== row.operation.requestFingerprint) {
        await this.database
          .update(paymentProviderSessions)
          .set({ status: "reconciliation_required", lastAttemptAt: now, updatedAt: now })
          .where(eq(paymentProviderSessions.id, row.operation.id));
        return {
          checkoutSessionId,
          provider: provider.id,
          status: "reconciliation_required",
          outcome: "permanent_incompatibility",
          diagnosticCode: "request_fingerprint_mismatch",
          retryable: false,
        };
      }
      try {
        const session = await provider.createCheckout(
          request,
          row.operation.providerIdempotencyKey,
        );
        providerSessionId = session.sessionId;
        await this.database
          .update(paymentProviderSessions)
          .set({
            status: "created",
            providerSessionId: session.sessionId,
            providerPaymentIntentId: session.paymentIntentId,
            checkoutUrl: session.url,
            providerExpiresAt: session.expiresAt,
            lastAttemptAt: now,
            updatedAt: now,
          })
          .where(eq(paymentProviderSessions.id, row.operation.id));
      } catch (error) {
        const status =
          error instanceof DefiniteProviderError
            ? "failed"
            : error instanceof AmbiguousProviderError
              ? "indeterminate"
              : "indeterminate";
        await this.database
          .update(paymentProviderSessions)
          .set({ status, lastAttemptAt: now, updatedAt: now })
          .where(eq(paymentProviderSessions.id, row.operation.id));
        const classified = classifyProviderError(error);
        return {
          checkoutSessionId,
          provider: provider.id,
          status,
          outcome: status === "failed" ? "permanent_incompatibility" : "transient_error",
          diagnosticCode: classified.code,
          retryable: status === "indeterminate",
        };
      }
    }

    try {
      await this.webhookService.reconcileSessionForProvider(provider.id, providerSessionId, now);
    } catch (error) {
      const classified = classifyProviderError(error);
      if (classified.kind === "permanent") {
        let nextStatus = row.operation.status;
        if (
          this.escalatePermanentErrors &&
          row.operation.status !== "reconciliation_required" &&
          row.payment.status !== "succeeded"
        ) {
          await this.database
            .update(paymentProviderSessions)
            .set({ status: "reconciliation_required", lastAttemptAt: now, updatedAt: now })
            .where(
              and(
                eq(paymentProviderSessions.id, row.operation.id),
                eq(paymentProviderSessions.provider, provider.id),
              ),
            );
          nextStatus = "reconciliation_required";
        }
        return {
          checkoutSessionId,
          provider: provider.id,
          status: nextStatus,
          outcome: "permanent_incompatibility",
          diagnosticCode: classified.code,
          retryable: false,
          error,
        };
      }

      await this.database
        .update(paymentProviderSessions)
        .set({ lastAttemptAt: now, updatedAt: now })
        .where(eq(paymentProviderSessions.id, row.operation.id));
      return {
        checkoutSessionId,
        provider: provider.id,
        status: row.operation.status,
        outcome: "transient_error",
        diagnosticCode: classified.code,
        retryable: true,
        error,
      };
    }

    const [updated] = await this.database
      .select({ status: paymentProviderSessions.status })
      .from(paymentProviderSessions)
      .where(eq(paymentProviderSessions.id, row.operation.id))
      .limit(1);

    return {
      checkoutSessionId,
      provider: provider.id,
      status: updated?.status ?? "reconciliation_required",
      outcome: "reconciled",
      diagnosticCode: null,
      retryable: false,
    };
  }
}
