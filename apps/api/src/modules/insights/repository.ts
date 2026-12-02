import { createHash } from "node:crypto";
import { and, desc, eq, gte, lt, ne, sql } from "drizzle-orm";
import {
  financialContextSnapshotSchema,
  insightsNarrativeResponseSchema,
  type FinancialContextSnapshot,
  type InsightsNarrativeResponse,
  type InsightsProviderMode,
} from "@flowledger/shared";
import type { Database } from "../../db/client.js";
import {
  cryptoTransferEvidence,
  financialInsightSnapshots,
  merchantMembers,
  merchants,
  payments,
  type membershipRole,
} from "../../db/schema.js";
import { buildFinancialAnalysisSummary, type RawProviderAggregate } from "./analysis.js";
import { ANOMALY_LOOKBACK_DAYS, detectAnomalies, type DailyMetricPoint } from "./anomaly.js";
import {
  buildFinancialFacts,
  computeContextFingerprint,
  CONTEXT_SCHEMA_VERSION,
  PROMPT_TEMPLATE_VERSION,
} from "./facts.js";
import { detectFinancialInsights } from "./rules-detector.js";
import { formatUtcDate, type ResolvedInsightsInterval } from "./time-windows.js";

type Db = Database["db"];

const DAY_MS = 24 * 60 * 60 * 1_000;

export type MembershipRoleValue = (typeof membershipRole.enumValues)[number];

export type InsightsAccessResult<T> =
  | { access: "not_found" }
  | { access: "suspended" }
  | { access: "forbidden" }
  | { access: "authorized"; role: MembershipRoleValue; value: T };

export interface StoredSnapshotRecord {
  id: string;
  status: "pending" | "ready" | "failed";
  contextFingerprint: string;
  providerMode: InsightsProviderMode;
  model: string | null;
  sourceDataAt: Date;
  generatedAt: Date | null;
  expiresAt: Date;
  failureCode: string | null;
  context: FinancialContextSnapshot | null;
  narrative: InsightsNarrativeResponse | null;
}

export function computeSnapshotCacheKey(input: {
  merchantId: string;
  currency: "USD";
  periodKey: string;
  contextFingerprint: string;
  contextSchemaVersion: string;
  promptTemplateVersion: string;
  providerMode: InsightsProviderMode;
  model: string | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.merchantId,
        input.currency,
        input.periodKey,
        input.contextFingerprint,
        input.contextSchemaVersion,
        input.promptTemplateVersion,
        input.providerMode,
        input.model ?? "",
      ]),
    )
    .digest("hex");
}

export class DrizzleInsightsRepository {
  constructor(private readonly database: Db) {}

  async authorizeMember(
    userId: string,
    merchantId: string,
  ): Promise<{ access: "not_found" | "suspended" | "authorized"; role?: MembershipRoleValue }> {
    const [row] = await this.database
      .select({
        status: merchants.status,
        role: merchantMembers.role,
      })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)))
      .limit(1);

    if (!row) return { access: "not_found" };
    if (row.status === "suspended") return { access: "suspended" };
    return { access: "authorized", role: row.role };
  }

  async loadContextForMember(
    userId: string,
    merchantId: string,
    interval: ResolvedInsightsInterval,
    now: Date = new Date(),
  ): Promise<InsightsAccessResult<FinancialContextSnapshot>> {
    const auth = await this.authorizeMember(userId, merchantId);
    if (auth.access === "not_found") return { access: "not_found" };
    if (auth.access === "suspended") return { access: "suspended" };

    const context = await this.computeContextTransactional(merchantId, interval, now, userId);
    return { access: "authorized", role: auth.role!, value: context };
  }

  async loadContextForActiveMerchant(
    merchantId: string,
    interval: ResolvedInsightsInterval,
    now: Date = new Date(),
  ): Promise<FinancialContextSnapshot | null> {
    const [merchant] = await this.database
      .select({ id: merchants.id, status: merchants.status })
      .from(merchants)
      .where(eq(merchants.id, merchantId))
      .limit(1);
    if (!merchant || merchant.status !== "active") {
      return null;
    }
    return this.computeContextTransactional(merchantId, interval, now);
  }

  private async computeContextTransactional(
    merchantId: string,
    interval: ResolvedInsightsInterval,
    now: Date,
    userId?: string,
  ): Promise<FinancialContextSnapshot> {
    const sourceDataAt = now.toISOString();
    const lookbackStart = new Date(interval.start.getTime() - ANOMALY_LOOKBACK_DAYS * DAY_MS);

    return this.database.transaction(
      async (tx) => {
        if (userId) {
          const [memberCheck] = await tx
            .select({ role: merchantMembers.role })
            .from(merchantMembers)
            .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
            .where(
              and(
                eq(merchantMembers.userId, userId),
                eq(merchantMembers.merchantId, merchantId),
                eq(merchants.status, "active"),
              ),
            )
            .limit(1);
          if (!memberCheck) {
            throw new Error("Unauthorized merchant context read");
          }
        }

        const baseCondition = and(
          eq(payments.merchantId, merchantId),
          eq(payments.currency, "USD"),
        );

        const [summary] = await tx
          .select({
            grossRevenueMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            ), 0)::text`,
            netEligibleGrossMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            ), 0)::text`,
            knownFeesMinor: sql<string>`coalesce(sum(${payments.feeMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            ), 0)::text`,
            pendingFeePayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} = 'pending'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            )::int`,
            succeededRevenueCount: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            )::int`,
            totalPayments: sql<number>`count(*) filter (
              where ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            successfulPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            failedPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'failed'
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            pendingPayments: sql<number>`count(*) filter (
              where ${payments.status} in ('pending', 'processing')
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            outstandingPendingVolumeMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} in ('pending', 'processing')
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            ), 0)::text`,
            previousGrossRevenueMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${interval.previousStart}
                and ${payments.succeededAt} < ${interval.previousEnd}
            ), 0)::text`,
            previousNetEligibleGrossMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${interval.previousStart}
                and ${payments.succeededAt} < ${interval.previousEnd}
            ), 0)::text`,
            previousKnownFeesMinor: sql<string>`coalesce(sum(${payments.feeMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${interval.previousStart}
                and ${payments.succeededAt} < ${interval.previousEnd}
            ), 0)::text`,
            previousPendingFeePayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} = 'pending'
                and ${payments.succeededAt} >= ${interval.previousStart}
                and ${payments.succeededAt} < ${interval.previousEnd}
            )::int`,
            previousTotalPayments: sql<number>`count(*) filter (
              where ${payments.createdAt} >= ${interval.previousStart}
                and ${payments.createdAt} < ${interval.previousEnd}
            )::int`,
            previousSuccessfulPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.createdAt} >= ${interval.previousStart}
                and ${payments.createdAt} < ${interval.previousEnd}
            )::int`,
            previousFailedPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'failed'
                and ${payments.createdAt} >= ${interval.previousStart}
                and ${payments.createdAt} < ${interval.previousEnd}
            )::int`,
            previousPendingPayments: sql<number>`count(*) filter (
              where ${payments.status} in ('pending', 'processing')
                and ${payments.createdAt} >= ${interval.previousStart}
                and ${payments.createdAt} < ${interval.previousEnd}
            )::int`,
          })
          .from(payments)
          .where(baseCondition);

        const providerDbRows = await tx
          .select({
            provider: payments.provider,
            totalPayments: sql<number>`count(*) filter (
              where ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            successfulPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            failedPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'failed'
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            pendingPayments: sql<number>`count(*) filter (
              where ${payments.status} in ('pending', 'processing')
                and ${payments.createdAt} >= ${interval.start}
                and ${payments.createdAt} < ${interval.end}
            )::int`,
            grossRevenueMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            ), 0)::text`,
            succeededRevenueCount: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            )::int`,
            knownFeesMinor: sql<string>`coalesce(sum(${payments.feeMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            ), 0)::text`,
            pendingFeePayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} = 'pending'
                and ${payments.succeededAt} >= ${interval.start}
                and ${payments.succeededAt} < ${interval.end}
            )::int`,
          })
          .from(payments)
          .where(baseCondition)
          .groupBy(payments.provider);

        const providerRows: RawProviderAggregate[] = providerDbRows
          .filter((row) => row.totalPayments > 0 || BigInt(row.grossRevenueMinor) > 0n)
          .map((row) => ({
            provider: row.provider,
            totalPayments: row.totalPayments,
            successfulPayments: row.successfulPayments,
            failedPayments: row.failedPayments,
            pendingPayments: row.pendingPayments,
            grossRevenueMinor: BigInt(row.grossRevenueMinor),
            succeededRevenueCount: row.succeededRevenueCount,
            knownFeesMinor: BigInt(row.knownFeesMinor),
            pendingFeePayments: row.pendingFeePayments,
          }));

        const [cryptoRow] = await tx
          .select({
            investigationCount: sql<number>`count(*)::int`,
          })
          .from(cryptoTransferEvidence)
          .where(
            and(
              eq(cryptoTransferEvidence.merchantId, merchantId),
              eq(cryptoTransferEvidence.confirmationState, "investigation_required"),
              lt(cryptoTransferEvidence.observedAt, interval.end),
            ),
          );

        const [firstActivityRow] = await tx
          .select({
            firstCreatedAt: sql<Date | string | null>`min(${payments.createdAt})`,
          })
          .from(payments)
          .where(and(baseCondition, lt(payments.createdAt, interval.end)));

        const dailyRevenueRows = await tx
          .select({
            date: sql<string>`to_char(date_trunc('day', ${payments.succeededAt} at time zone 'UTC'), 'YYYY-MM-DD')`,
            grossRevenueMinor: sql<string>`coalesce(sum(${payments.amountMinor}), 0)::text`,
          })
          .from(payments)
          .where(
            and(
              baseCondition,
              eq(payments.status, "succeeded"),
              gte(payments.succeededAt, lookbackStart),
              lt(payments.succeededAt, interval.end),
            ),
          )
          .groupBy(sql`date_trunc('day', ${payments.succeededAt} at time zone 'UTC')`);

        const dailyVolumeRows = await tx
          .select({
            date: sql<string>`to_char(date_trunc('day', ${payments.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`,
            paymentCount: sql<number>`count(*)::int`,
          })
          .from(payments)
          .where(
            and(
              baseCondition,
              gte(payments.createdAt, lookbackStart),
              lt(payments.createdAt, interval.end),
            ),
          )
          .groupBy(sql`date_trunc('day', ${payments.createdAt} at time zone 'UTC')`);

        const dailyMap = new Map<string, DailyMetricPoint>();
        for (const row of dailyRevenueRows) {
          dailyMap.set(row.date, {
            date: row.date,
            grossRevenueMinor: BigInt(row.grossRevenueMinor),
            paymentCount: 0,
          });
        }
        for (const row of dailyVolumeRows) {
          const existing = dailyMap.get(row.date);
          if (existing) {
            existing.paymentCount = row.paymentCount;
          } else {
            dailyMap.set(row.date, {
              date: row.date,
              grossRevenueMinor: 0n,
              paymentCount: row.paymentCount,
            });
          }
        }

        const firstCreatedAt = firstActivityRow?.firstCreatedAt
          ? formatUtcDate(new Date(firstActivityRow.firstCreatedAt))
          : null;

        const analysis = buildFinancialAnalysisSummary(
          {
            grossRevenueMinor: BigInt(summary?.grossRevenueMinor ?? "0"),
            netEligibleGrossMinor: BigInt(summary?.netEligibleGrossMinor ?? "0"),
            knownFeesMinor: BigInt(summary?.knownFeesMinor ?? "0"),
            pendingFeePayments: summary?.pendingFeePayments ?? 0,
            succeededRevenueCount: summary?.succeededRevenueCount ?? 0,
            totalPayments: summary?.totalPayments ?? 0,
            successfulPayments: summary?.successfulPayments ?? 0,
            failedPayments: summary?.failedPayments ?? 0,
            pendingPayments: summary?.pendingPayments ?? 0,
            outstandingPendingVolumeMinor: BigInt(summary?.outstandingPendingVolumeMinor ?? "0"),
            previousGrossRevenueMinor: BigInt(summary?.previousGrossRevenueMinor ?? "0"),
            previousNetEligibleGrossMinor: BigInt(summary?.previousNetEligibleGrossMinor ?? "0"),
            previousKnownFeesMinor: BigInt(summary?.previousKnownFeesMinor ?? "0"),
            previousPendingFeePayments: summary?.previousPendingFeePayments ?? 0,
            previousTotalPayments: summary?.previousTotalPayments ?? 0,
            previousSuccessfulPayments: summary?.previousSuccessfulPayments ?? 0,
            previousFailedPayments: summary?.previousFailedPayments ?? 0,
            previousPendingPayments: summary?.previousPendingPayments ?? 0,
            investigationRequiredCryptoCount: cryptoRow?.investigationCount ?? 0,
            providerRows,
          },
          interval,
        );

        const anomalies = detectAnomalies({
          intervalStart: interval.start,
          intervalEnd: interval.end,
          partialCurrentDayIncluded: interval.partialCurrentDayIncluded,
          firstActivityDate: firstCreatedAt,
          dailySeries: [...dailyMap.values()],
        });

        const insights = detectFinancialInsights(analysis, anomalies);
        const facts = buildFinancialFacts(analysis, anomalies, sourceDataAt);
        const contextFingerprint = computeContextFingerprint({
          merchantId,
          currency: "USD",
          analysis,
          anomalies,
          insights,
        });

        return financialContextSnapshotSchema.parse({
          contextSchemaVersion: CONTEXT_SCHEMA_VERSION,
          promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
          merchantId,
          currency: "USD",
          sourceDataAt,
          contextFingerprint,
          analysis,
          anomalies,
          insights,
          facts,
        });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async findSnapshotByCacheKey(
    merchantId: string,
    cacheKey: string,
  ): Promise<StoredSnapshotRecord | null> {
    const [row] = await this.database
      .select()
      .from(financialInsightSnapshots)
      .where(
        and(
          eq(financialInsightSnapshots.merchantId, merchantId),
          eq(financialInsightSnapshots.cacheKey, cacheKey),
        ),
      )
      .limit(1);
    if (!row) return null;
    return this.decodeSnapshotRow(row);
  }

  async findLatestSnapshotForMerchant(
    merchantId: string,
    periodKey?: string,
  ): Promise<StoredSnapshotRecord | null> {
    const [row] = await this.database
      .select()
      .from(financialInsightSnapshots)
      .where(
        periodKey
          ? and(
              eq(financialInsightSnapshots.merchantId, merchantId),
              eq(financialInsightSnapshots.periodKey, periodKey),
            )
          : eq(financialInsightSnapshots.merchantId, merchantId),
      )
      .orderBy(desc(financialInsightSnapshots.updatedAt))
      .limit(1);
    if (!row) return null;
    return this.decodeSnapshotRow(row);
  }

  async markSnapshotPending(input: {
    merchantId: string;
    periodKey: string;
    periodStart: Date;
    periodEnd: Date;
    contextFingerprint: string;
    providerMode: InsightsProviderMode;
    model: string | null;
    sourceDataAt: Date;
    expiresAt: Date;
  }): Promise<{ id: string; cacheKey: string }> {
    const cacheKey = computeSnapshotCacheKey({
      merchantId: input.merchantId,
      currency: "USD",
      periodKey: input.periodKey,
      contextFingerprint: input.contextFingerprint,
      contextSchemaVersion: CONTEXT_SCHEMA_VERSION,
      promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
      providerMode: input.providerMode,
      model: input.model,
    });
    const now = new Date();
    const [row] = await this.database
      .insert(financialInsightSnapshots)
      .values({
        merchantId: input.merchantId,
        currency: "USD",
        periodKey: input.periodKey,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        contextFingerprint: input.contextFingerprint,
        contextSchemaVersion: CONTEXT_SCHEMA_VERSION,
        promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
        providerMode: input.providerMode,
        model: input.model,
        cacheKey,
        status: "pending",
        sourceDataAt: input.sourceDataAt,
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [financialInsightSnapshots.merchantId, financialInsightSnapshots.cacheKey],
        set: {
          status: "pending",
          failureCode: null,
          sourceDataAt: input.sourceDataAt,
          expiresAt: input.expiresAt,
          updatedAt: now,
        },
        setWhere: ne(financialInsightSnapshots.status, "ready"),
      })
      .returning({ id: financialInsightSnapshots.id });

    return { id: row!.id, cacheKey };
  }

  async saveReadySnapshot(input: {
    merchantId: string;
    periodKey: string;
    periodStart: Date;
    periodEnd: Date;
    context: FinancialContextSnapshot;
    narrative: InsightsNarrativeResponse;
    providerMode: InsightsProviderMode;
    model: string | null;
    expiresAt: Date;
  }): Promise<{ id: string; cacheKey: string }> {
    const cacheKey = computeSnapshotCacheKey({
      merchantId: input.merchantId,
      currency: "USD",
      periodKey: input.periodKey,
      contextFingerprint: input.context.contextFingerprint,
      contextSchemaVersion: input.context.contextSchemaVersion,
      promptTemplateVersion: input.context.promptTemplateVersion,
      providerMode: input.providerMode,
      model: input.model,
    });
    const sourceDataAt = new Date(input.context.sourceDataAt);
    const generatedAt = new Date(input.narrative.generatedAt);
    const now = new Date();
    const payload = {
      context: input.context,
      narrative: input.narrative,
    };

    const [row] = await this.database
      .insert(financialInsightSnapshots)
      .values({
        merchantId: input.merchantId,
        currency: "USD",
        periodKey: input.periodKey,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        contextFingerprint: input.context.contextFingerprint,
        contextSchemaVersion: input.context.contextSchemaVersion,
        promptTemplateVersion: input.context.promptTemplateVersion,
        providerMode: input.providerMode,
        model: input.model,
        cacheKey,
        status: "ready",
        payloadJson: payload,
        failureCode: null,
        sourceDataAt,
        generatedAt,
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [financialInsightSnapshots.merchantId, financialInsightSnapshots.cacheKey],
        set: {
          status: "ready",
          payloadJson: payload,
          failureCode: null,
          sourceDataAt,
          generatedAt,
          expiresAt: input.expiresAt,
          updatedAt: now,
        },
      })
      .returning({ id: financialInsightSnapshots.id });

    return { id: row!.id, cacheKey };
  }

  async markSnapshotFailed(
    merchantId: string,
    cacheKey: string,
    failureCode: string,
  ): Promise<void> {
    await this.database
      .update(financialInsightSnapshots)
      .set({
        status: "failed",
        failureCode: failureCode.slice(0, 80),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(financialInsightSnapshots.merchantId, merchantId),
          eq(financialInsightSnapshots.cacheKey, cacheKey),
        ),
      );
  }

  async listMerchantsNeedingDeterministicRefresh(
    limit: number,
    now: Date = new Date(),
  ): Promise<Array<{ merchantId: string; periodKey: string }>> {
    const staleThreshold = now;
    const stalePendingThreshold = new Date(now.getTime() - 60_000);
    const rows = await this.database
      .select({
        merchantId: merchants.id,
        latestStatus: sql<string | null>`(
          select s.status::text
          from ${financialInsightSnapshots} s
          where s.merchant_id = ${merchants.id}
            and s.period_key = 'preset:30d'
            and s.provider_mode = 'rules'
          order by s.updated_at desc
          limit 1
        )`,
        latestExpiresAt: sql<Date | string | null>`(
          select s.expires_at
          from ${financialInsightSnapshots} s
          where s.merchant_id = ${merchants.id}
            and s.period_key = 'preset:30d'
            and s.provider_mode = 'rules'
          order by s.updated_at desc
          limit 1
        )`,
        hasStalePending: sql<boolean>`exists(
          select 1 from ${financialInsightSnapshots} s
          where s.merchant_id = ${merchants.id}
            and s.status = 'pending'
            and s.updated_at < ${stalePendingThreshold}
        )`,
      })
      .from(merchants)
      .where(eq(merchants.status, "active"))
      .limit(limit * 3);

    const targets: Array<{ merchantId: string; periodKey: string }> = [];
    for (const row of rows) {
      if (targets.length >= limit) break;
      const expired =
        !row.latestExpiresAt || new Date(row.latestExpiresAt).getTime() <= staleThreshold.getTime();
      if (row.hasStalePending || !row.latestStatus || row.latestStatus !== "ready" || expired) {
        targets.push({ merchantId: row.merchantId, periodKey: "preset:30d" });
      }
    }
    return targets;
  }

  private decodeSnapshotRow(
    row: typeof financialInsightSnapshots.$inferSelect,
  ): StoredSnapshotRecord {
    let context: FinancialContextSnapshot | null = null;
    let narrative: InsightsNarrativeResponse | null = null;
    if (row.status === "ready" && row.payloadJson && typeof row.payloadJson === "object") {
      const parsedContext = financialContextSnapshotSchema.safeParse(row.payloadJson.context);
      const parsedNarrative = insightsNarrativeResponseSchema.safeParse(row.payloadJson.narrative);
      if (parsedContext.success && parsedNarrative.success) {
        context = parsedContext.data;
        narrative = parsedNarrative.data;
      }
    }

    return {
      id: row.id,
      status: row.status,
      contextFingerprint: row.contextFingerprint,
      providerMode: row.providerMode,
      model: row.model,
      sourceDataAt: row.sourceDataAt,
      generatedAt: row.generatedAt,
      expiresAt: row.expiresAt,
      failureCode: row.failureCode,
      context,
      narrative,
    };
  }
}
