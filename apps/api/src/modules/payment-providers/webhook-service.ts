import { and, eq, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  paymentEvents,
  paymentProviderSessions,
  payments,
  webhookEvents,
} from "../../db/schema.js";
import {
  isProviderSessionId,
  paymentMethodForProvider,
  type CheckoutProvider,
  type VerifiedProviderEvent,
} from "./types.js";

const supportedEvents = new Set([
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "manual.reconciliation",
]);

type Db = Database["db"];

export class ProviderWebhookService {
  constructor(
    private readonly database: Db,
    private readonly provider: CheckoutProvider,
  ) {}

  async process(event: VerifiedProviderEvent, now = new Date()): Promise<void> {
    await this.database
      .insert(webhookEvents)
      .values({
        provider: this.provider.id,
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
          and(
            eq(webhookEvents.provider, this.provider.id),
            eq(webhookEvents.providerEventId, event.id),
          ),
        );
      return;
    }

    if (!event.objectId || !isProviderSessionId(this.provider.id, event.objectId)) {
      await this.quarantine(event, "invalid_session_id", now);
      return;
    }

    let providerSession;
    try {
      providerSession = await this.provider.retrieveCheckout(event.objectId);
    } catch {
      await this.database
        .update(webhookEvents)
        .set({ outcome: "retryable_failure", diagnosticCode: "provider_retrieval_failed" })
        .where(
          and(
            eq(webhookEvents.provider, this.provider.id),
            eq(webhookEvents.providerEventId, event.id),
          ),
        );
      throw new Error("Authoritative provider state could not be retrieved");
    }

    await this.database.transaction(async (transaction) => {
      const [storedEvent] = await transaction
        .select()
        .from(webhookEvents)
        .where(
          and(
            eq(webhookEvents.provider, this.provider.id),
            eq(webhookEvents.providerEventId, event.id),
          ),
        )
        .for("update")
        .limit(1);
      if (!storedEvent) throw new Error("Webhook event record disappeared");
      if (["processed", "ignored", "quarantined"].includes(storedEvent.outcome)) return;

      const correlation = providerSession.checkoutSessionId
        ? or(
            eq(paymentProviderSessions.providerSessionId, providerSession.sessionId),
            eq(paymentProviderSessions.checkoutSessionId, providerSession.checkoutSessionId),
          )
        : eq(paymentProviderSessions.providerSessionId, providerSession.sessionId);
      const [operation] = await transaction
        .select()
        .from(paymentProviderSessions)
        .where(and(eq(paymentProviderSessions.provider, this.provider.id), correlation))
        .for("update")
        .limit(1);
      if (!operation) {
        await transaction
          .update(webhookEvents)
          .set({ outcome: "quarantined", processedAt: now, diagnosticCode: "unknown_checkout" })
          .where(eq(webhookEvents.id, storedEvent.id));
        return;
      }

      const [payment] = await transaction
        .select()
        .from(payments)
        .where(
          and(eq(payments.id, operation.paymentId), eq(payments.merchantId, operation.merchantId)),
        )
        .for("update")
        .limit(1);
      const mismatch =
        !payment ||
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
        await transaction
          .update(webhookEvents)
          .set({ outcome: "quarantined", processedAt: now, diagnosticCode: "correlation_mismatch" })
          .where(eq(webhookEvents.id, storedEvent.id));
        return;
      }

      await transaction
        .update(paymentProviderSessions)
        .set({
          status: providerSession.state === "expired" ? "expired" : "created",
          providerSessionId: providerSession.sessionId,
          providerPaymentIntentId:
            providerSession.paymentIntentId ?? operation.providerPaymentIntentId,
          checkoutUrl: providerSession.url,
          providerExpiresAt: providerSession.expiresAt,
          updatedAt: now,
        })
        .where(eq(paymentProviderSessions.id, operation.id));

      let nextStatus: typeof payment.status = payment.status;
      if (providerSession.paymentState === "paid") nextStatus = "succeeded";
      else if (providerSession.state === "expired") nextStatus = "expired";
      else if (
        event.type === "checkout.session.async_payment_failed" &&
        providerSession.state === "complete" &&
        providerSession.paymentState === "unpaid"
      ) {
        nextStatus = "failed";
      } else if (providerSession.state === "complete") nextStatus = "processing";

      const mayTransition =
        payment.status !== "succeeded" &&
        ((nextStatus === "succeeded" &&
          ["pending", "processing", "failed", "expired"].includes(payment.status)) ||
          (nextStatus === "processing" && payment.status === "pending") ||
          (nextStatus === "failed" &&
            (payment.status === "pending" || payment.status === "processing")) ||
          (nextStatus === "expired" &&
            (payment.status === "pending" || payment.status === "processing")));
      if (mayTransition && nextStatus !== payment.status) {
        const succeededAt =
          nextStatus === "succeeded" ? (providerSession.confirmedAt ?? now) : null;
        await transaction
          .update(payments)
          .set({
            status: nextStatus,
            succeededAt,
            paymentMethod: paymentMethodForProvider(this.provider.id),
            feeMinor:
              this.provider.id === "local_crypto"
                ? 0n
                : providerSession.fee.status === "known"
                  ? providerSession.fee.amountMinor
                  : payment.feeMinor,
            feeStatus:
              this.provider.id === "local_crypto"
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

      await transaction
        .update(webhookEvents)
        .set({ outcome: "processed", processedAt: now, diagnosticCode: null })
        .where(eq(webhookEvents.id, storedEvent.id));
    });
  }

  private async quarantine(
    event: VerifiedProviderEvent,
    diagnosticCode: string,
    now: Date,
  ): Promise<void> {
    await this.database
      .update(webhookEvents)
      .set({ outcome: "quarantined", processedAt: now, diagnosticCode })
      .where(
        and(
          eq(webhookEvents.provider, this.provider.id),
          eq(webhookEvents.providerEventId, event.id),
        ),
      );
  }
}
