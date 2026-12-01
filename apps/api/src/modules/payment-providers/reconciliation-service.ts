import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  paymentLinks,
  paymentProviderSessions,
  payments,
} from "../../db/schema.js";
import {
  AmbiguousProviderError,
  DefiniteProviderError,
  type CheckoutProvider,
  type ProviderCheckoutRequest,
} from "./types.js";
import type { ProviderWebhookService } from "./webhook-service.js";

type Db = Database["db"];
const SAFE_IDEMPOTENCY_RECOVERY_WINDOW_MS = 23 * 60 * 60 * 1_000;

export class ProviderReconciliationService {
  constructor(
    private readonly database: Db,
    private readonly provider: CheckoutProvider,
    private readonly webhookService: ProviderWebhookService,
  ) {}

  async reconcile(checkoutSessionId: string, now = new Date()): Promise<string> {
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
      .where(
        and(
          eq(paymentProviderSessions.checkoutSessionId, checkoutSessionId),
          eq(paymentProviderSessions.provider, this.provider.id),
        ),
      )
      .limit(1);
    if (!row) throw new Error("Provider checkout operation not found");
    if (row.operation.status === "failed" || row.operation.status === "expired") {
      return row.operation.status;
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
          .set({ status: "reconciliation_required", updatedAt: now })
          .where(eq(paymentProviderSessions.id, row.operation.id));
        return "reconciliation_required";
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
          .set({ status: "reconciliation_required", updatedAt: now })
          .where(eq(paymentProviderSessions.id, row.operation.id));
        return "reconciliation_required";
      }
      try {
        const session = await this.provider.createCheckout(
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
        return status;
      }
    }

    await this.webhookService.process(
      {
        id: `reconcile_${row.operation.id.replaceAll("-", "")}`,
        type: "manual.reconciliation",
        livemode: false,
        accountId: null,
        objectId: providerSessionId,
      },
      now,
    );
    const [updated] = await this.database
      .select({ status: paymentProviderSessions.status })
      .from(paymentProviderSessions)
      .where(eq(paymentProviderSessions.id, row.operation.id))
      .limit(1);
    return updated?.status ?? "reconciliation_required";
  }
}
