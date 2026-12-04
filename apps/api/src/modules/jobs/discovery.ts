import { and, asc, eq, inArray, isNotNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  paymentProviderSessions,
  payments,
  webhookEvents,
} from "../../db/schema.js";
import type { PaymentProviderId } from "../payment-providers/types.js";

type Db = Database["db"];

export interface RecoverableSessionCandidate {
  readonly checkoutSessionId: string;
  readonly provider: string;
  readonly status: (typeof paymentProviderSessions.$inferSelect)["status"];
  readonly paymentStatus: (typeof payments.$inferSelect)["status"];
}

export interface RecoverableDiscoveryOptions {
  readonly excludeSessionIds?: ReadonlySet<string>;
}

export interface ProviderBacklogMetrics {
  readonly provider: string;
  readonly recoverableCount: number;
  readonly reconciliationRequiredCount: number;
  readonly indeterminateCount: number;
  readonly pendingFeeCount: number;
  readonly oldestUnresolvedAgeSeconds: number | null;
  readonly retryableWebhookCount: number;
}

export interface ReconciliationBacklogSnapshot {
  readonly observedAt: string;
  readonly totalRecoverable: number;
  readonly totalReconciliationRequired: number;
  readonly oldestUnresolvedAgeSeconds: number | null;
  readonly byProvider: ProviderBacklogMetrics[];
}

function normalizeProviderScope(
  providerScope?: PaymentProviderId | readonly PaymentProviderId[] | null,
): readonly PaymentProviderId[] | null {
  if (!providerScope) return null;
  if (typeof providerScope === "string") return [providerScope];
  return providerScope.length > 0 ? providerScope : null;
}

/**
 * Interleave candidates fairly across providers in round-robin order while
 * preserving oldest-updated-first order within each provider bucket.
 */
function interleaveByProvider(
  candidates: readonly RecoverableSessionCandidate[],
  limit: number,
): RecoverableSessionCandidate[] {
  const buckets = new Map<string, RecoverableSessionCandidate[]>();
  for (const item of candidates) {
    const list = buckets.get(item.provider);
    if (list) list.push(item);
    else buckets.set(item.provider, [item]);
  }
  const providers = [...buckets.keys()];
  const result: RecoverableSessionCandidate[] = [];
  let round = 0;
  while (result.length < limit) {
    let addedInRound = false;
    for (const provider of providers) {
      const list = buckets.get(provider)!;
      if (round < list.length) {
        result.push(list[round]!);
        addedInRound = true;
        if (result.length >= limit) break;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }
  return result;
}

export class JobDiscoveryService {
  private readonly providerScope: readonly PaymentProviderId[] | null;

  constructor(
    private readonly database: Db,
    providerScope?: PaymentProviderId | readonly PaymentProviderId[] | null,
  ) {
    this.providerScope = normalizeProviderScope(providerScope);
  }

  private providerFilter(
    column: typeof paymentProviderSessions.provider | typeof webhookEvents.provider,
  ): SQL | undefined {
    if (!this.providerScope) return undefined;
    if (this.providerScope.length === 1) return eq(column, this.providerScope[0]!);
    return inArray(column, [...this.providerScope]);
  }

  async listRecoverableCheckoutSessions(
    limit: number,
    options: RecoverableDiscoveryOptions = {},
  ): Promise<RecoverableSessionCandidate[]> {
    const excluded = options.excludeSessionIds ? [...options.excludeSessionIds] : [];
    // Fetch extra rows per query so round-robin interleaving across multiple
    // providers cannot be starved when one provider has a large backlog.
    const fetchLimit = Math.min(500, Math.max(limit * 4, 50));

    const statusConditions: Array<SQL | undefined> = [
      this.providerFilter(paymentProviderSessions.provider),
      excluded.length > 0
        ? notInArray(paymentProviderSessions.checkoutSessionId, excluded)
        : undefined,
      or(
        and(
          inArray(paymentProviderSessions.status, [
            "creating",
            "indeterminate",
            "reconciliation_required",
          ]),
          inArray(payments.status, ["pending", "processing"]),
        ),
        and(
          inArray(payments.status, ["pending", "processing"]),
          isNotNull(paymentProviderSessions.providerSessionId),
          eq(paymentProviderSessions.status, "created"),
        ),
      ),
    ];

    const byStatus = await this.database
      .select({
        checkoutSessionId: paymentProviderSessions.checkoutSessionId,
        provider: paymentProviderSessions.provider,
        status: paymentProviderSessions.status,
        paymentStatus: payments.status,
      })
      .from(paymentProviderSessions)
      .innerJoin(payments, eq(payments.id, paymentProviderSessions.paymentId))
      .where(and(...statusConditions))
      .orderBy(asc(paymentProviderSessions.updatedAt), asc(paymentProviderSessions.id))
      .limit(fetchLimit);

    const webhookConditions: Array<SQL | undefined> = [
      this.providerFilter(webhookEvents.provider),
      excluded.length > 0
        ? notInArray(paymentProviderSessions.checkoutSessionId, excluded)
        : undefined,
      eq(webhookEvents.outcome, "retryable_failure"),
      isNotNull(webhookEvents.providerObjectId),
    ];

    const byWebhook = await this.database
      .select({
        checkoutSessionId: paymentProviderSessions.checkoutSessionId,
        provider: paymentProviderSessions.provider,
        status: paymentProviderSessions.status,
        paymentStatus: payments.status,
      })
      .from(webhookEvents)
      .innerJoin(
        paymentProviderSessions,
        and(
          eq(paymentProviderSessions.provider, webhookEvents.provider),
          eq(paymentProviderSessions.providerSessionId, webhookEvents.providerObjectId),
        ),
      )
      .innerJoin(payments, eq(payments.id, paymentProviderSessions.paymentId))
      .where(and(...webhookConditions))
      .orderBy(asc(webhookEvents.lastAttemptAt), asc(webhookEvents.id))
      .limit(fetchLimit);

    const seen = new Set<string>();
    const deduped: RecoverableSessionCandidate[] = [];
    for (const row of [...byStatus, ...byWebhook]) {
      if (seen.has(row.checkoutSessionId)) continue;
      seen.add(row.checkoutSessionId);
      deduped.push(row);
    }

    // If scoped to a single provider, preserve exact FIFO order; across multiple
    // providers, interleave fairly so no provider starves another.
    if (this.providerScope && this.providerScope.length === 1) {
      return deduped.slice(0, limit);
    }
    return interleaveByProvider(deduped, limit);
  }

  async listRecoverableCheckoutSessionIds(
    limit: number,
    options: RecoverableDiscoveryOptions = {},
  ): Promise<string[]> {
    const sessions = await this.listRecoverableCheckoutSessions(limit, options);
    return sessions.map((row) => row.checkoutSessionId);
  }

  async listIndeterminateCheckoutSessionIds(limit: number): Promise<string[]> {
    const conditions: Array<SQL | undefined> = [
      this.providerFilter(paymentProviderSessions.provider),
      inArray(paymentProviderSessions.status, ["creating", "indeterminate"]),
    ];
    const rows = await this.database
      .select({ checkoutSessionId: paymentProviderSessions.checkoutSessionId })
      .from(paymentProviderSessions)
      .where(and(...conditions))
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
      provider: string | null;
      providerSessionId: string | null;
      providerStatus: (typeof paymentProviderSessions.$inferSelect)["status"] | null;
    }>
  > {
    const joinCondition = this.providerScope
      ? and(
          eq(paymentProviderSessions.checkoutSessionId, checkoutSessions.id),
          this.providerFilter(paymentProviderSessions.provider)!,
        )
      : eq(paymentProviderSessions.checkoutSessionId, checkoutSessions.id);

    return this.database
      .select({
        checkoutSessionId: checkoutSessions.id,
        paymentId: checkoutSessions.paymentId,
        paymentStatus: payments.status,
        provider: paymentProviderSessions.provider,
        providerSessionId: paymentProviderSessions.providerSessionId,
        providerStatus: paymentProviderSessions.status,
      })
      .from(checkoutSessions)
      .innerJoin(payments, eq(payments.id, checkoutSessions.paymentId))
      .leftJoin(paymentProviderSessions, joinCondition)
      .where(and(eq(checkoutSessions.status, "pending"), lte(checkoutSessions.expiresAt, now)))
      .orderBy(asc(checkoutSessions.expiresAt), asc(checkoutSessions.id))
      .limit(limit);
  }

  async listPendingFeeCheckoutSessionIds(limit: number): Promise<string[]> {
    const conditions: Array<SQL | undefined> = [
      eq(payments.status, "succeeded"),
      eq(payments.feeStatus, "pending"),
      this.providerFilter(paymentProviderSessions.provider),
      isNotNull(paymentProviderSessions.providerSessionId),
    ];
    const rows = await this.database
      .select({
        checkoutSessionId: paymentProviderSessions.checkoutSessionId,
      })
      .from(payments)
      .innerJoin(paymentProviderSessions, eq(paymentProviderSessions.paymentId, payments.id))
      .where(and(...conditions))
      .orderBy(asc(payments.updatedAt), asc(payments.id))
      .limit(limit);
    return rows.map((row) => row.checkoutSessionId);
  }

  async getReconciliationBacklogMetrics(now = new Date()): Promise<ReconciliationBacklogSnapshot> {
    const providerRows = await this.database
      .select({
        provider: paymentProviderSessions.provider,
        recoverableCount: sql<number>`count(*) filter (
          where ${paymentProviderSessions.status} in ('creating', 'indeterminate', 'reconciliation_required')
             or (${payments.status} in ('pending', 'processing')
                 and ${paymentProviderSessions.providerSessionId} is not null
                 and ${paymentProviderSessions.status} = 'created')
        )::int`,
        reconciliationRequiredCount: sql<number>`count(*) filter (
          where ${paymentProviderSessions.status} = 'reconciliation_required'
        )::int`,
        indeterminateCount: sql<number>`count(*) filter (
          where ${paymentProviderSessions.status} in ('creating', 'indeterminate')
        )::int`,
        pendingFeeCount: sql<number>`count(*) filter (
          where ${payments.status} = 'succeeded'
            and ${payments.feeStatus} = 'pending'
            and ${paymentProviderSessions.providerSessionId} is not null
        )::int`,
        oldestUnresolvedCreatedAt: sql<
          string | null
        >`min(${paymentProviderSessions.createdAt}) filter (
          where ${paymentProviderSessions.status} in ('creating', 'indeterminate', 'reconciliation_required')
             or (${payments.status} in ('pending', 'processing')
                 and ${paymentProviderSessions.providerSessionId} is not null
                 and ${paymentProviderSessions.status} = 'created')
        )::text`,
      })
      .from(paymentProviderSessions)
      .innerJoin(payments, eq(payments.id, paymentProviderSessions.paymentId))
      .where(this.providerFilter(paymentProviderSessions.provider))
      .groupBy(paymentProviderSessions.provider);

    const webhookRows = await this.database
      .select({
        provider: webhookEvents.provider,
        retryableCount: sql<number>`count(*)::int`,
      })
      .from(webhookEvents)
      .where(
        and(
          this.providerFilter(webhookEvents.provider),
          eq(webhookEvents.outcome, "retryable_failure"),
        ),
      )
      .groupBy(webhookEvents.provider);

    const retryableByProvider = new Map(
      webhookRows.map((row) => [row.provider, Number(row.retryableCount)]),
    );

    const nowMs = now.getTime();
    let totalRecoverable = 0;
    let totalReconciliationRequired = 0;
    let maxOldestAgeSeconds: number | null = null;

    const byProvider: ProviderBacklogMetrics[] = providerRows.map((row) => {
      const oldestMs = row.oldestUnresolvedCreatedAt
        ? Date.parse(row.oldestUnresolvedCreatedAt)
        : Number.NaN;
      const ageSeconds = Number.isFinite(oldestMs)
        ? Math.max(0, Math.floor((nowMs - oldestMs) / 1_000))
        : null;
      if (ageSeconds !== null) {
        maxOldestAgeSeconds =
          maxOldestAgeSeconds === null ? ageSeconds : Math.max(maxOldestAgeSeconds, ageSeconds);
      }
      totalRecoverable += row.recoverableCount;
      totalReconciliationRequired += row.reconciliationRequiredCount;
      return {
        provider: row.provider,
        recoverableCount: row.recoverableCount,
        reconciliationRequiredCount: row.reconciliationRequiredCount,
        indeterminateCount: row.indeterminateCount,
        pendingFeeCount: row.pendingFeeCount,
        oldestUnresolvedAgeSeconds: ageSeconds,
        retryableWebhookCount: retryableByProvider.get(row.provider) ?? 0,
      };
    });

    return {
      observedAt: now.toISOString(),
      totalRecoverable,
      totalReconciliationRequired,
      oldestUnresolvedAgeSeconds: maxOldestAgeSeconds,
      byProvider,
    };
  }
}
