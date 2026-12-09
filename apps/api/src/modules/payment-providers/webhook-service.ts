import { and, eq, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  paymentEvents,
  paymentProviderSessions,
  payments,
  webhookEvents,
} from "../../db/schema.js";
import { asProviderRegistry, type ProviderRegistry } from "./registry.js";
import {
  DefiniteProviderError,
  classifyProviderError,
  isProviderSessionId,
  paymentMethodForProvider,
  type CheckoutProvider,
  type PaymentProviderId,
  type ProviderCheckoutSession,
  type VerifiedProviderEvent,
} from "./types.js";
import { recordCryptoVerification, recordWebhook } from "../observability/index.js";

const supportedEvents = new Set([
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "manual.reconciliation",
]);

type Db = Database["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class ProviderWebhookService {
  private readonly registry: ProviderRegistry;

  constructor(
    private readonly database: Db,
    providerOrRegistry: CheckoutProvider | ProviderRegistry,
  ) {
    this.registry = asProviderRegistry(providerOrRegistry);
  }

  async process(event: VerifiedProviderEvent, now = new Date()): Promise<void> {
    await this.processForProvider(this.registry.defaultProviderId, event, now);
  }

  async processForProvider(
    providerId: PaymentProviderId,
    event: VerifiedProviderEvent,
    now = new Date(),
  ): Promise<void> {
    const provider = this.registry.require(providerId);

    await this.database
      .insert(webhookEvents)
      .values({
        provider: provider.id,
        providerEventId: event.id,
        eventType: event.type,
        providerObjectId: event.objectId,
        outcome: "received",
        receivedAt: now,
        lastAttemptAt: now,
      })
      .onConflictDoUpdate({
        target: [webhookEvents.provider, webhookEvents.providerEventId],
        set: {
          attemptCount: sql`${webhookEvents.attemptCount} + 1`,
          lastAttemptAt: now,
        },
      });

    if (!supportedEvents.has(event.type)) {
      await this.database
        .update(webhookEvents)
        .set({ outcome: "ignored", processedAt: now, diagnosticCode: "unsupported_event" })
        .where(
          and(eq(webhookEvents.provider, provider.id), eq(webhookEvents.providerEventId, event.id)),
        );
      recordWebhook(provider.id, "ignored");
      return;
    }

    if (!event.objectId || !isProviderSessionId(provider.id, event.objectId)) {
      await this.quarantine(provider.id, event, "invalid_session_id", now);
      recordWebhook(provider.id, "quarantined");
      return;
    }

    let providerSession: ProviderCheckoutSession;
    try {
      providerSession = await provider.retrieveCheckout(event.objectId);
    } catch (error) {
      const classified = classifyProviderError(error);
      if (classified.kind === "permanent") {
        await this.quarantine(provider.id, event, classified.code, now);
        recordWebhook(provider.id, "quarantined");
        if (provider.id === "local_crypto") {
          recordCryptoVerification(classified.code);
        }
        return;
      }
      await this.database
        .update(webhookEvents)
        .set({
          outcome: "retryable_failure",
          diagnosticCode: "provider_retrieval_failed",
        })
        .where(
          and(eq(webhookEvents.provider, provider.id), eq(webhookEvents.providerEventId, event.id)),
        );
      recordWebhook(provider.id, "retryable_failure");
      throw new Error("Authoritative provider state could not be retrieved", { cause: error });
    }

    await this.database.transaction(async (transaction) => {
      // Canonical lock order: webhook_events -> payment_provider_sessions -> checkout_sessions -> payments.
      const [storedEvent] = await transaction
        .select()
        .from(webhookEvents)
        .where(
          and(eq(webhookEvents.provider, provider.id), eq(webhookEvents.providerEventId, event.id)),
        )
        .for("update")
        .limit(1);
      if (!storedEvent) throw new Error("Webhook event record disappeared");
      if (
        event.type !== "manual.reconciliation" &&
        ["processed", "ignored", "quarantined"].includes(storedEvent.outcome)
      ) {
        recordWebhook(provider.id, "duplicate");
        return;
      }

      const applied = await this.applyProviderSession(
        transaction,
        provider.id,
        providerSession,
        event.type,
        now,
      );
      if (applied.outcome === "quarantined") {
        await transaction
          .update(webhookEvents)
          .set({
            outcome: "quarantined",
            processedAt: now,
            diagnosticCode: applied.diagnosticCode,
          })
          .where(eq(webhookEvents.id, storedEvent.id));
        recordWebhook(provider.id, "quarantined");
        if (provider.id === "local_crypto") {
          recordCryptoVerification(applied.diagnosticCode ?? "quarantined");
        }
        return;
      }

      await transaction
        .update(webhookEvents)
        .set({ outcome: "processed", processedAt: now, diagnosticCode: null })
        .where(eq(webhookEvents.id, storedEvent.id));
      recordWebhook(provider.id, "processed");
      if (provider.id === "local_crypto") {
        recordCryptoVerification("verified");
      }
    });
  }

  async reconcileSession(sessionId: string, now = new Date()): Promise<void> {
    await this.reconcileSessionForProvider(this.registry.defaultProviderId, sessionId, now);
  }

  async reconcileSessionForProvider(
    providerId: PaymentProviderId,
    sessionId: string,
    now = new Date(),
  ): Promise<void> {
    const provider = this.registry.require(providerId);
    if (!sessionId || !isProviderSessionId(provider.id, sessionId)) {
      throw new DefiniteProviderError(
        "Invalid provider checkout session identifier",
        "invalid_session_id",
      );
    }

    const providerSession = await provider.retrieveCheckout(sessionId);

    await this.database.transaction(async (transaction) => {
      const applied = await this.applyProviderSession(
        transaction,
        provider.id,
        providerSession,
        "manual.reconciliation",
        now,
      );
      if (applied.outcome === "quarantined") {
        if (applied.operationId) {
          await transaction
            .update(paymentProviderSessions)
            .set({ status: "reconciliation_required", lastAttemptAt: now, updatedAt: now })
            .where(eq(paymentProviderSessions.id, applied.operationId));
          return;
        }
        throw new DefiniteProviderError(
          `Provider checkout reconciliation failed: ${applied.diagnosticCode}`,
          "correlation_mismatch",
        );
      }

      await transaction
        .update(webhookEvents)
        .set({ outcome: "processed", processedAt: now, diagnosticCode: null })
        .where(
          and(
            eq(webhookEvents.provider, provider.id),
            eq(webhookEvents.providerObjectId, sessionId),
            eq(webhookEvents.outcome, "retryable_failure"),
          ),
        );
    });
  }

  private async applyProviderSession(
    transaction: Transaction,
    providerId: PaymentProviderId,
    providerSession: ProviderCheckoutSession,
    eventType: string,
    now: Date,
  ): Promise<
    | { outcome: "processed"; operationId: string }
    | {
        outcome: "quarantined";
        diagnosticCode: "unknown_checkout" | "correlation_mismatch";
        operationId: string | null;
      }
  > {
    const correlation = providerSession.checkoutSessionId
      ? or(
          eq(paymentProviderSessions.providerSessionId, providerSession.sessionId),
          eq(paymentProviderSessions.checkoutSessionId, providerSession.checkoutSessionId),
        )
      : eq(paymentProviderSessions.providerSessionId, providerSession.sessionId);

    // 1. Lock payment_provider_sessions first.
    const [operation] = await transaction
      .select()
      .from(paymentProviderSessions)
      .where(and(eq(paymentProviderSessions.provider, providerId), correlation))
      .for("update")
      .limit(1);
    if (!operation) {
      return { outcome: "quarantined", diagnosticCode: "unknown_checkout", operationId: null };
    }

    // 2. Lock checkout_sessions second (canonical lock ordering).
    const [checkout] = await transaction
      .select({ id: checkoutSessions.id, paymentId: checkoutSessions.paymentId })
      .from(checkoutSessions)
      .where(
        and(
          eq(checkoutSessions.id, operation.checkoutSessionId),
          eq(checkoutSessions.merchantId, operation.merchantId),
        ),
      )
      .for("update")
      .limit(1);

    // 3. Lock payments third (canonical lock ordering).
    const [payment] = await transaction
      .select()
      .from(payments)
      .where(
        and(eq(payments.id, operation.paymentId), eq(payments.merchantId, operation.merchantId)),
      )
      .for("update")
      .limit(1);

    const mismatch =
      !checkout ||
      !payment ||
      checkout.paymentId !== payment.id ||
      providerSession.checkoutSessionId !== operation.checkoutSessionId ||
      providerSession.paymentId !== operation.paymentId ||
      providerSession.merchantId !== operation.merchantId ||
      providerSession.amountMinor !== payment.amountMinor ||
      providerSession.currency !== payment.currency ||
      (operation.providerSessionId !== null &&
        operation.providerSessionId !== providerSession.sessionId) ||
      (operation.providerPaymentIntentId !== null &&
        providerSession.paymentIntentId !== null &&
        operation.providerPaymentIntentId !== providerSession.paymentIntentId);
    if (mismatch || !payment) {
      return {
        outcome: "quarantined",
        diagnosticCode: "correlation_mismatch",
        operationId: operation.id,
      };
    }

    let nextStatus: typeof payment.status = payment.status;
    if (providerSession.paymentState === "paid") {
      nextStatus = "succeeded";
    } else if (providerSession.state === "expired") {
      nextStatus = "expired";
    } else if (
      eventType === "checkout.session.async_payment_failed" &&
      providerSession.state === "complete" &&
      providerSession.paymentState === "unpaid"
    ) {
      nextStatus = "failed";
    } else if (providerSession.state === "complete") {
      nextStatus = "processing";
    }

    const mayTransition =
      payment.status !== "succeeded" &&
      ((nextStatus === "succeeded" &&
        ["pending", "processing", "failed", "expired"].includes(payment.status)) ||
        (nextStatus === "processing" && payment.status === "pending") ||
        (nextStatus === "failed" &&
          (payment.status === "pending" || payment.status === "processing")) ||
        (nextStatus === "expired" && payment.status === "pending"));

    const effectivePaymentStatus = mayTransition ? nextStatus : payment.status;

    const nextOperationStatus: (typeof paymentProviderSessions.$inferSelect)["status"] =
      providerSession.investigationRequired
        ? "reconciliation_required"
        : effectivePaymentStatus === "succeeded"
          ? "created"
          : effectivePaymentStatus === "failed"
            ? "failed"
            : providerSession.state === "expired" && effectivePaymentStatus === "expired"
              ? "expired"
              : "created";

    await transaction
      .update(paymentProviderSessions)
      .set({
        status: nextOperationStatus,
        providerSessionId: providerSession.sessionId,
        providerPaymentIntentId:
          providerSession.paymentIntentId ?? operation.providerPaymentIntentId,
        checkoutUrl: providerSession.url,
        providerExpiresAt: providerSession.expiresAt,
        lastAttemptAt: now,
        updatedAt: now,
      })
      .where(eq(paymentProviderSessions.id, operation.id));

    if (mayTransition && nextStatus !== payment.status) {
      const succeededAt = nextStatus === "succeeded" ? (providerSession.confirmedAt ?? now) : null;
      await transaction
        .update(payments)
        .set({
          status: nextStatus,
          succeededAt,
          paymentMethod: paymentMethodForProvider(providerId),
          feeMinor:
            providerId === "local_crypto"
              ? 0n
              : providerSession.fee.status === "known"
                ? providerSession.fee.amountMinor
                : payment.feeMinor,
          feeStatus:
            providerId === "local_crypto"
              ? "not_applicable"
              : providerSession.fee.status === "known"
                ? "known"
                : payment.feeStatus,
          updatedAt: now,
        })
        .where(eq(payments.id, payment.id));
      await transaction.insert(paymentEvents).values({
        paymentId: payment.id,
        previousStatus: payment.status,
        newStatus: nextStatus,
        eventType: "status_changed",
        createdAt: succeededAt ?? now,
      });
    } else if (payment.status === "succeeded" && providerSession.fee.status === "known") {
      await transaction
        .update(payments)
        .set({
          feeMinor: providerSession.fee.amountMinor,
          feeStatus: "known",
          updatedAt: now,
        })
        .where(and(eq(payments.id, payment.id), eq(payments.feeStatus, "pending")));
    }

    return { outcome: "processed", operationId: operation.id };
  }

  private async quarantine(
    providerId: PaymentProviderId,
    event: VerifiedProviderEvent,
    diagnosticCode: string,
    now: Date,
  ): Promise<void> {
    await this.database
      .update(webhookEvents)
      .set({ outcome: "quarantined", processedAt: now, diagnosticCode })
      .where(
        and(eq(webhookEvents.provider, providerId), eq(webhookEvents.providerEventId, event.id)),
      );
  }
}
