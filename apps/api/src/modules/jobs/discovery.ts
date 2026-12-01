import { and, asc, eq, inArray, isNotNull, lte, or } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  paymentProviderSessions,
  payments,
  webhookEvents,
} from "../../db/schema.js";
import type { PaymentProviderId } from "../payment-providers/types.js";

type Db = Database["db"];

export class JobDiscoveryService {
  constructor(
    private readonly database: Db,
    private readonly providerId: PaymentProviderId,
  ) {}

  async listRecoverableCheckoutSessionIds(limit: number): Promise<string[]> {
    const byStatus = await this.database
      .select({ checkoutSessionId: paymentProviderSessions.checkoutSessionId })
      .from(paymentProviderSessions)
      .innerJoin(payments, eq(payments.id, paymentProviderSessions.paymentId))
      .where(
        and(
          eq(paymentProviderSessions.provider, this.providerId),
          or(
            inArray(paymentProviderSessions.status, [
              "creating",
              "indeterminate",
              "reconciliation_required",
            ]),
            and(
              inArray(payments.status, ["pending", "processing"]),
              isNotNull(paymentProviderSessions.providerSessionId),
              eq(paymentProviderSessions.status, "created"),
            ),
          ),
        ),
      )
      .orderBy(asc(paymentProviderSessions.updatedAt), asc(paymentProviderSessions.id))
      .limit(limit);

    const byWebhook = await this.database
      .select({
        checkoutSessionId: paymentProviderSessions.checkoutSessionId,
      })
      .from(webhookEvents)
      .innerJoin(
        paymentProviderSessions,
        and(
          eq(paymentProviderSessions.provider, webhookEvents.provider),
          eq(paymentProviderSessions.providerSessionId, webhookEvents.providerObjectId),
        ),
      )
      .where(
        and(
          eq(webhookEvents.provider, this.providerId),
          eq(webhookEvents.outcome, "retryable_failure"),
          isNotNull(webhookEvents.providerObjectId),
        ),
      )
      .orderBy(asc(webhookEvents.lastAttemptAt), asc(webhookEvents.id))
      .limit(limit);

    const seen = new Set<string>();
    const ids: string[] = [];
    for (const row of [...byStatus, ...byWebhook]) {
      if (seen.has(row.checkoutSessionId)) continue;
      seen.add(row.checkoutSessionId);
      ids.push(row.checkoutSessionId);
      if (ids.length >= limit) break;
    }
    return ids;
  }

  async listIndeterminateCheckoutSessionIds(limit: number): Promise<string[]> {
    const rows = await this.database
      .select({ checkoutSessionId: paymentProviderSessions.checkoutSessionId })
      .from(paymentProviderSessions)
      .where(
        and(
          eq(paymentProviderSessions.provider, this.providerId),
          inArray(paymentProviderSessions.status, ["creating", "indeterminate"]),
        ),
      )
      .orderBy(asc(paymentProviderSessions.updatedAt), asc(paymentProviderSessions.id))
      .limit(limit);
    return rows.map((row) => row.checkoutSessionId);
  }

  async listExpiredCheckoutCandidates(
    limit: number,
    now = new Date(),
  ): Promise<
    Array<{
      checkoutSessionId: string;
      paymentId: string;
      paymentStatus: (typeof payments.$inferSelect)["status"];
      providerSessionId: string | null;
      providerStatus: (typeof paymentProviderSessions.$inferSelect)["status"] | null;
    }>
  > {
    return this.database
      .select({
        checkoutSessionId: checkoutSessions.id,
        paymentId: checkoutSessions.paymentId,
        paymentStatus: payments.status,
        providerSessionId: paymentProviderSessions.providerSessionId,
        providerStatus: paymentProviderSessions.status,
      })
      .from(checkoutSessions)
      .innerJoin(payments, eq(payments.id, checkoutSessions.paymentId))
      .leftJoin(
        paymentProviderSessions,
        and(
          eq(paymentProviderSessions.checkoutSessionId, checkoutSessions.id),
          eq(paymentProviderSessions.provider, this.providerId),
        ),
      )
      .where(and(eq(checkoutSessions.status, "pending"), lte(checkoutSessions.expiresAt, now)))
      .orderBy(asc(checkoutSessions.expiresAt), asc(checkoutSessions.id))
      .limit(limit);
  }

  async listPendingFeeCheckoutSessionIds(limit: number): Promise<string[]> {
    const rows = await this.database
      .select({
        checkoutSessionId: paymentProviderSessions.checkoutSessionId,
      })
      .from(payments)
      .innerJoin(paymentProviderSessions, eq(paymentProviderSessions.paymentId, payments.id))
      .where(
        and(
          eq(payments.status, "succeeded"),
          eq(payments.feeStatus, "pending"),
          eq(paymentProviderSessions.provider, this.providerId),
          isNotNull(paymentProviderSessions.providerSessionId),
        ),
      )
      .orderBy(asc(payments.updatedAt), asc(payments.id))
      .limit(limit);
    return rows.map((row) => row.checkoutSessionId);
  }
}
