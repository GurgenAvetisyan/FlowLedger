import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  cryptoOverviewResponseSchema,
  dashboardMetricsSchema,
  paymentDetailsSchema,
  paymentListResponseSchema,
  type CryptoNetworkInfo,
  type CryptoOverviewQuery,
  type CryptoOverviewResponse,
  type DashboardMetrics,
  type PaymentDetails,
  type PaymentEvent,
  type PaymentListResponse,
  type PaymentMethod,
  type PaymentStatus,
} from "@flowledger/shared";
import type { Database } from "../../db/client.js";
import {
  cryptoPaymentIntents,
  cryptoSubmissionIntents,
  cryptoTransferEvidence,
  merchantMembers,
  merchants,
  paymentEvents,
  paymentProviderSessions,
  payments,
} from "../../db/schema.js";
import {
  LOCAL_CRYPTO_NETWORK_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "../payment-providers/crypto/constants.js";
import { formatTokenAtomic } from "../payment-providers/crypto/money.js";
import { toPaymentEvent, toPaymentSummary } from "./dto.js";
import { InvalidPaymentTransitionError, canTransitionPayment } from "./transitions.js";
import type {
  DashboardRequest,
  MerchantAccess,
  PaymentListRequest,
  PaymentRepository,
  PaymentResult,
} from "./types.js";

type Db = Database["db"];

function bigintPercentageChange(current: bigint, previous: bigint): number | null {
  if (previous === 0n) return null;
  return Number(((current - previous) * 10_000n) / previous) / 100;
}

function countPercentageChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return ((current - previous) / previous) * 100;
}

function utcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function fillRevenueDays(
  start: Date,
  end: Date,
  rows: Array<{ date: string; grossRevenueMinor: string }>,
) {
  const values = new Map(rows.map((row) => [row.date, row.grossRevenueMinor]));
  const result: Array<{ date: string; grossRevenueMinor: string }> = [];
  for (let cursor = new Date(start); cursor < end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const date = utcDate(cursor);
    result.push({ date, grossRevenueMinor: values.get(date) ?? "0" });
  }
  return result;
}

function escapeSearch(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export class PaymentNotFoundError extends Error {
  constructor() {
    super("Payment not found");
    this.name = "PaymentNotFoundError";
  }
}

export class DrizzlePaymentRepository implements PaymentRepository {
  constructor(private readonly database: Db) {}

  private async merchantAccess(
    database: Db,
    userId: string,
    merchantId: string,
  ): Promise<MerchantAccess> {
    const [membership] = await database
      .select({ status: merchants.status })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)))
      .limit(1);
    if (!membership) return "not_found";
    return membership.status === "suspended" ? "suspended" : "authorized";
  }

  async dashboard(
    userId: string,
    merchantId: string,
    request: DashboardRequest,
  ): Promise<PaymentResult<DashboardMetrics>> {
    const merchantAccess = await this.merchantAccess(this.database, userId, merchantId);
    if (merchantAccess !== "authorized") return { access: merchantAccess };
    return this.database.transaction(
      async (transaction) => {
        const duration = request.interval.end.getTime() - request.interval.start.getTime();
        const previousStart = new Date(request.interval.start.getTime() - duration);
        const base = and(
          eq(payments.merchantId, merchantId),
          eq(merchantMembers.userId, userId),
          eq(merchants.status, "active"),
          eq(payments.currency, request.currency),
        );
        const [summary] = await transaction
          .select({
            grossRevenueMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${request.interval.start}
                and ${payments.succeededAt} < ${request.interval.end}
            ), 0)::text`,
            totalFeesMinor: sql<string>`coalesce(sum(${payments.feeMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${request.interval.start}
                and ${payments.succeededAt} < ${request.interval.end}
            ), 0)::text`,
            netEligibleGrossMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${request.interval.start}
                and ${payments.succeededAt} < ${request.interval.end}
            ), 0)::text`,
            pendingFeePayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} = 'pending'
                and ${payments.succeededAt} >= ${request.interval.start}
                and ${payments.succeededAt} < ${request.interval.end}
            )::int`,
            totalPayments: sql<number>`count(*) filter (
              where ${payments.createdAt} >= ${request.interval.start}
                and ${payments.createdAt} < ${request.interval.end}
            )::int`,
            successfulPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.createdAt} >= ${request.interval.start}
                and ${payments.createdAt} < ${request.interval.end}
            )::int`,
            failedPayments: sql<number>`count(*) filter (
              where ${payments.status} = 'failed'
                and ${payments.createdAt} >= ${request.interval.start}
                and ${payments.createdAt} < ${request.interval.end}
            )::int`,
            pendingPayments: sql<number>`count(*) filter (
              where ${payments.status} in ('pending', 'processing')
                and ${payments.createdAt} >= ${request.interval.start}
                and ${payments.createdAt} < ${request.interval.end}
            )::int`,
            previousGrossRevenueMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.succeededAt} >= ${previousStart}
                and ${payments.succeededAt} < ${request.interval.start}
            ), 0)::text`,
            previousFeesMinor: sql<string>`coalesce(sum(${payments.feeMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${previousStart}
                and ${payments.succeededAt} < ${request.interval.start}
            ), 0)::text`,
            previousNetEligibleGrossMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} <> 'pending'
                and ${payments.succeededAt} >= ${previousStart}
                and ${payments.succeededAt} < ${request.interval.start}
            ), 0)::text`,
            previousPendingFeePayments: sql<number>`count(*) filter (
              where ${payments.status} = 'succeeded'
                and ${payments.feeStatus} = 'pending'
                and ${payments.succeededAt} >= ${previousStart}
                and ${payments.succeededAt} < ${request.interval.start}
            )::int`,
            previousTotalPayments: sql<number>`count(*) filter (
              where ${payments.createdAt} >= ${previousStart}
                and ${payments.createdAt} < ${request.interval.start}
            )::int`,
          })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .where(base);

        const revenueRows = await transaction
          .select({
            date: sql<string>`to_char(date_trunc('day', ${payments.succeededAt} at time zone 'UTC'), 'YYYY-MM-DD')`,
            grossRevenueMinor: sql<string>`sum(${payments.amountMinor})::text`,
          })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .where(
            and(
              base,
              eq(payments.status, "succeeded"),
              gte(payments.succeededAt, request.interval.start),
              lt(payments.succeededAt, request.interval.end),
            ),
          )
          .groupBy(sql`date_trunc('day', ${payments.succeededAt} at time zone 'UTC')`)
          .orderBy(sql`date_trunc('day', ${payments.succeededAt} at time zone 'UTC')`);

        const methodRows = await transaction
          .select({
            paymentMethod: payments.paymentMethod,
            paymentCount: sql<number>`count(*)::int`,
            grossRevenueMinor: sql<string>`sum(${payments.amountMinor})::text`,
          })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .where(
            and(
              base,
              eq(payments.status, "succeeded"),
              gte(payments.succeededAt, request.interval.start),
              lt(payments.succeededAt, request.interval.end),
            ),
          )
          .groupBy(payments.paymentMethod)
          .orderBy(payments.paymentMethod);

        const recentRows = await transaction
          .select({ payment: payments })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .where(
            and(
              base,
              gte(payments.createdAt, request.interval.start),
              lt(payments.createdAt, request.interval.end),
            ),
          )
          .orderBy(desc(payments.createdAt), desc(payments.id))
          .limit(5);

        const currentGross = BigInt(summary?.grossRevenueMinor ?? "0");
        const netEligibleGross = BigInt(summary?.netEligibleGrossMinor ?? "0");
        const currentFees = BigInt(summary?.totalFeesMinor ?? "0");
        const previousGross = BigInt(summary?.previousGrossRevenueMinor ?? "0");
        const previousNetEligibleGross = BigInt(summary?.previousNetEligibleGrossMinor ?? "0");
        const previousFees = BigInt(summary?.previousFeesMinor ?? "0");
        const successful = summary?.successfulPayments ?? 0;
        const failed = summary?.failedPayments ?? 0;
        const denominator = successful + failed;
        return {
          access: "authorized",
          value: dashboardMetricsSchema.parse({
            merchantId,
            currency: request.currency,
            interval: {
              start: request.interval.start.toISOString(),
              end: request.interval.end.toISOString(),
            },
            grossRevenueMinor: currentGross.toString(),
            netRevenueMinor: (netEligibleGross - currentFees).toString(),
            totalFeesMinor: currentFees.toString(),
            netRevenueComplete: (summary?.pendingFeePayments ?? 0) === 0,
            pendingFeePayments: summary?.pendingFeePayments ?? 0,
            totalPayments: summary?.totalPayments ?? 0,
            successfulPayments: successful,
            failedPayments: failed,
            pendingPayments: summary?.pendingPayments ?? 0,
            successRate: denominator === 0 ? null : (successful / denominator) * 100,
            previousPeriod: {
              grossRevenueMinor: previousGross.toString(),
              netRevenueMinor: (previousNetEligibleGross - previousFees).toString(),
              netRevenueComplete: (summary?.previousPendingFeePayments ?? 0) === 0,
              pendingFeePayments: summary?.previousPendingFeePayments ?? 0,
              totalPayments: summary?.previousTotalPayments ?? 0,
              grossRevenueChangePercent: bigintPercentageChange(currentGross, previousGross),
              totalPaymentsChangePercent: countPercentageChange(
                summary?.totalPayments ?? 0,
                summary?.previousTotalPayments ?? 0,
              ),
            },
            revenueByDay: fillRevenueDays(
              request.interval.start,
              request.interval.end,
              revenueRows,
            ),
            paymentMethodDistribution: methodRows.map((row) => ({
              paymentMethod: row.paymentMethod as PaymentMethod,
              paymentCount: row.paymentCount,
              grossRevenueMinor: row.grossRevenueMinor,
            })),
            recentPayments: recentRows.map(({ payment }) => toPaymentSummary(payment)),
          }),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async list(
    userId: string,
    merchantId: string,
    request: PaymentListRequest,
  ): Promise<PaymentResult<PaymentListResponse>> {
    const access = await this.merchantAccess(this.database, userId, merchantId);
    if (access !== "authorized") return { access };

    const conditions: Array<SQL | undefined> = [
      eq(payments.merchantId, merchantId),
      eq(merchantMembers.userId, userId),
      eq(merchants.status, "active"),
      request.status ? inArray(payments.status, request.status) : undefined,
      request.paymentMethod ? inArray(payments.paymentMethod, request.paymentMethod) : undefined,
      request.currency ? eq(payments.currency, request.currency) : undefined,
      request.interval ? gte(payments.createdAt, request.interval.start) : undefined,
      request.interval ? lt(payments.createdAt, request.interval.end) : undefined,
    ];
    if (request.search) {
      const pattern = `%${escapeSearch(request.search)}%`;
      conditions.push(
        or(
          ilike(payments.reference, pattern),
          ilike(payments.customerName, pattern),
          ilike(payments.customerEmail, pattern),
        ),
      );
    }
    const where = and(...conditions);
    const primary =
      request.sort === "amount"
        ? request.direction === "asc"
          ? asc(payments.amountMinor)
          : desc(payments.amountMinor)
        : request.direction === "asc"
          ? asc(payments.createdAt)
          : desc(payments.createdAt);
    const secondary = request.direction === "asc" ? asc(payments.id) : desc(payments.id);

    return this.database.transaction(
      async (transaction) => {
        const [totalRow] = await transaction
          .select({ total: count() })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .where(where);
        const rows = await transaction
          .select({ payment: payments })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .where(where)
          .orderBy(primary, secondary)
          .limit(request.pageSize)
          .offset((request.page - 1) * request.pageSize);
        const total = totalRow?.total ?? 0;
        return {
          access: "authorized",
          value: paymentListResponseSchema.parse({
            items: rows.map(({ payment }) => toPaymentSummary(payment)),
            total,
            page: request.page,
            pageSize: request.pageSize,
            totalPages: total === 0 ? 0 : Math.ceil(total / request.pageSize),
          }),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async detail(
    userId: string,
    merchantId: string,
    paymentId: string,
  ): Promise<PaymentResult<PaymentDetails | undefined>> {
    const access = await this.merchantAccess(this.database, userId, merchantId);
    if (access !== "authorized") return { access };
    const [row] = await this.database
      .select({ payment: payments })
      .from(payments)
      .innerJoin(merchants, eq(merchants.id, payments.merchantId))
      .innerJoin(
        merchantMembers,
        and(
          eq(merchantMembers.merchantId, payments.merchantId),
          eq(merchantMembers.userId, userId),
        ),
      )
      .where(
        and(
          eq(payments.id, paymentId),
          eq(payments.merchantId, merchantId),
          eq(merchantMembers.userId, userId),
          eq(merchants.status, "active"),
        ),
      )
      .limit(1);
    if (!row) return { access: "authorized", value: undefined };
    const events = await this.database
      .select()
      .from(paymentEvents)
      .where(eq(paymentEvents.paymentId, paymentId))
      .orderBy(asc(paymentEvents.createdAt), asc(paymentEvents.id));

    let crypto: PaymentDetails["crypto"] = null;
    if (row.payment.provider === "local_crypto") {
      const [intent] = await this.database
        .select()
        .from(cryptoPaymentIntents)
        .where(
          and(
            eq(cryptoPaymentIntents.paymentId, paymentId),
            eq(cryptoPaymentIntents.merchantId, merchantId),
          ),
        )
        .limit(1);
      if (intent) {
        const evidenceRows = await this.database
          .select()
          .from(cryptoTransferEvidence)
          .where(
            and(
              eq(cryptoTransferEvidence.paymentId, paymentId),
              eq(cryptoTransferEvidence.merchantId, merchantId),
            ),
          )
          .orderBy(desc(cryptoTransferEvidence.updatedAt), desc(cryptoTransferEvidence.id))
          .limit(5);
        const preferred =
          evidenceRows.find((entry) => entry.confirmationState === "investigation_required") ??
          evidenceRows.find((entry) => entry.confirmationState === "confirmed") ??
          evidenceRows.find((entry) => entry.matchedExpectedAmount) ??
          evidenceRows[0];
        crypto = {
          networkName: LOCAL_CRYPTO_NETWORK_NAME,
          chainId: intent.chainId.toString(),
          chainInstanceId: intent.chainInstanceId,
          tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
          tokenAddress: intent.tokenAddress,
          receivingAddress: intent.receivingAddress,
          amountTokenAtomic: intent.amountTokenAtomic.toString(),
          amountTokenDisplay: formatTokenAtomic(intent.amountTokenAtomic),
          txHash: preferred?.txHash ?? null,
          confirmationsObserved: preferred?.confirmationsObserved ?? 0,
          requiredConfirmations: intent.requiredConfirmations,
          confirmationState: preferred?.confirmationState ?? null,
          observedAt: preferred?.observedAt?.toISOString() ?? null,
          confirmedAt: preferred?.confirmedAt?.toISOString() ?? null,
          diagnosticCode: preferred?.diagnosticCode ?? null,
        };
      }
    }

    return {
      access: "authorized",
      value: paymentDetailsSchema.parse({
        ...toPaymentSummary(row.payment),
        events: events.map(toPaymentEvent),
        crypto,
      }),
    };
  }

  async events(
    userId: string,
    merchantId: string,
    paymentId: string,
  ): Promise<PaymentResult<PaymentEvent[] | undefined>> {
    const detail = await this.detail(userId, merchantId, paymentId);
    if (detail.access !== "authorized") return detail;
    if (!detail.value) return { access: "authorized", value: undefined };
    return { access: "authorized", value: detail.value.events };
  }

  async cryptoOverview(
    userId: string,
    merchantId: string,
    query: CryptoOverviewQuery,
    network: CryptoNetworkInfo,
  ): Promise<PaymentResult<CryptoOverviewResponse>> {
    const access = await this.merchantAccess(this.database, userId, merchantId);
    if (access !== "authorized") return { access };

    return this.database.transaction(
      async (transaction) => {
        const tenantBase = and(
          eq(payments.merchantId, merchantId),
          eq(merchantMembers.userId, userId),
          eq(merchants.status, "active"),
          or(eq(payments.provider, "local_crypto"), eq(payments.paymentMethod, "crypto")),
        );

        const investigationExistsSql = sql`exists (
          select 1
          from ${cryptoTransferEvidence}
          where ${cryptoTransferEvidence.paymentId} = ${payments.id}
            and ${cryptoTransferEvidence.merchantId} = ${payments.merchantId}
            and ${cryptoTransferEvidence.confirmationState} = 'investigation_required'
        )`;

        const investigationCondition = sql`(${paymentProviderSessions.status} = 'reconciliation_required' or ${investigationExistsSql})`;

        // Summary joins ONLY 1:1 tables (crypto_payment_intents, payment_provider_sessions)
        // so multiple crypto_transfer_evidence rows can never duplicate monetary totals.
        const [summaryRow] = await transaction
          .select({
            confirmedVolumeMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (where ${payments.status} = 'succeeded'), 0)::text`,
            confirmedTokenAtomic: sql<string>`coalesce(sum(${cryptoPaymentIntents.amountTokenAtomic}) filter (where ${payments.status} = 'succeeded' and ${payments.provider} = 'local_crypto'), 0)::text`,
            confirmedCount: sql<number>`count(*) filter (where ${payments.status} = 'succeeded')::int`,
            pendingCount: sql<number>`count(*) filter (where ${payments.status} = 'pending')::int`,
            processingCount: sql<number>`count(*) filter (where ${payments.status} = 'processing')::int`,
            pendingVolumeMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (where ${payments.status} in ('pending', 'processing')), 0)::text`,
            investigationCount: sql<number>`count(*) filter (where ${investigationCondition})::int`,
            blockchainBackedCount: sql<number>`count(*) filter (where ${payments.provider} = 'local_crypto' and ${cryptoPaymentIntents.id} is not null)::int`,
            seededSandboxCount: sql<number>`count(*) filter (where ${payments.provider} <> 'local_crypto' or ${cryptoPaymentIntents.id} is null)::int`,
            totalCount: sql<number>`count(*)::int`,
          })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .leftJoin(
            cryptoPaymentIntents,
            and(
              eq(cryptoPaymentIntents.paymentId, payments.id),
              eq(cryptoPaymentIntents.merchantId, payments.merchantId),
            ),
          )
          .leftJoin(
            paymentProviderSessions,
            and(
              eq(paymentProviderSessions.paymentId, payments.id),
              eq(paymentProviderSessions.merchantId, payments.merchantId),
            ),
          )
          .where(tenantBase);

        const listConditions: Array<SQL | undefined> = [
          tenantBase,
          query.status ? inArray(payments.status, query.status) : undefined,
          query.source === "local_crypto"
            ? and(
                eq(payments.provider, "local_crypto"),
                sql`${cryptoPaymentIntents.id} is not null`,
              )
            : query.source === "sandbox"
              ? or(ne(payments.provider, "local_crypto"), sql`${cryptoPaymentIntents.id} is null`)
              : undefined,
          query.investigationOnly ? investigationCondition : undefined,
        ];

        if (query.search) {
          const pattern = `%${escapeSearch(query.search)}%`;
          listConditions.push(
            or(
              ilike(payments.reference, pattern),
              ilike(payments.customerName, pattern),
              ilike(payments.customerEmail, pattern),
              ilike(cryptoPaymentIntents.receivingAddress, pattern),
              sql`exists (
                select 1
                from ${cryptoTransferEvidence}
                where ${cryptoTransferEvidence.paymentId} = ${payments.id}
                  and ${cryptoTransferEvidence.merchantId} = ${payments.merchantId}
                  and ${cryptoTransferEvidence.txHash} ilike ${pattern} escape '\\'
              )`,
              sql`exists (
                select 1
                from ${cryptoSubmissionIntents}
                where ${cryptoSubmissionIntents.paymentIntentId} = ${cryptoPaymentIntents.id}
                  and ${cryptoSubmissionIntents.txHash} ilike ${pattern} escape '\\'
              )`,
            ),
          );
        }

        const listWhere = and(...listConditions);

        const [totalRow] = await transaction
          .select({ total: count() })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .leftJoin(
            cryptoPaymentIntents,
            and(
              eq(cryptoPaymentIntents.paymentId, payments.id),
              eq(cryptoPaymentIntents.merchantId, payments.merchantId),
            ),
          )
          .leftJoin(
            paymentProviderSessions,
            and(
              eq(paymentProviderSessions.paymentId, payments.id),
              eq(paymentProviderSessions.merchantId, payments.merchantId),
            ),
          )
          .where(listWhere);

        const pageRows = await transaction
          .select({
            payment: payments,
            intent: cryptoPaymentIntents,
            providerSessionStatus: paymentProviderSessions.status,
          })
          .from(payments)
          .innerJoin(merchants, eq(merchants.id, payments.merchantId))
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, payments.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .leftJoin(
            cryptoPaymentIntents,
            and(
              eq(cryptoPaymentIntents.paymentId, payments.id),
              eq(cryptoPaymentIntents.merchantId, payments.merchantId),
            ),
          )
          .leftJoin(
            paymentProviderSessions,
            and(
              eq(paymentProviderSessions.paymentId, payments.id),
              eq(paymentProviderSessions.merchantId, payments.merchantId),
            ),
          )
          .where(listWhere)
          .orderBy(desc(payments.createdAt), desc(payments.id))
          .limit(query.pageSize)
          .offset((query.page - 1) * query.pageSize);

        const blockchainPaymentIds = pageRows
          .filter((row) => row.payment.provider === "local_crypto" && row.intent !== null)
          .map((row) => row.payment.id);
        const blockchainIntentIds = pageRows
          .filter((row) => row.payment.provider === "local_crypto" && row.intent !== null)
          .map((row) => row.intent!.id);

        const evidenceByPaymentId = new Map<
          string,
          Array<typeof cryptoTransferEvidence.$inferSelect>
        >();
        if (blockchainPaymentIds.length > 0) {
          const allEvidence = await transaction
            .select()
            .from(cryptoTransferEvidence)
            .where(
              and(
                eq(cryptoTransferEvidence.merchantId, merchantId),
                inArray(cryptoTransferEvidence.paymentId, blockchainPaymentIds),
              ),
            )
            .orderBy(desc(cryptoTransferEvidence.updatedAt), desc(cryptoTransferEvidence.id));
          for (const entry of allEvidence) {
            const existing = evidenceByPaymentId.get(entry.paymentId);
            if (existing) existing.push(entry);
            else evidenceByPaymentId.set(entry.paymentId, [entry]);
          }
        }

        const activeSubmissionByIntentId = new Map<string, string | null>();
        if (blockchainIntentIds.length > 0) {
          const submissions = await transaction
            .select({
              paymentIntentId: cryptoSubmissionIntents.paymentIntentId,
              txHash: cryptoSubmissionIntents.txHash,
            })
            .from(cryptoSubmissionIntents)
            .where(
              and(
                inArray(cryptoSubmissionIntents.paymentIntentId, blockchainIntentIds),
                ne(cryptoSubmissionIntents.state, "failed"),
              ),
            )
            .orderBy(desc(cryptoSubmissionIntents.createdAt), desc(cryptoSubmissionIntents.id));
          for (const submission of submissions) {
            if (!activeSubmissionByIntentId.has(submission.paymentIntentId)) {
              activeSubmissionByIntentId.set(submission.paymentIntentId, submission.txHash);
            }
          }
        }

        const items = pageRows.map((row) => {
          const isBlockchainBacked = row.payment.provider === "local_crypto" && row.intent !== null;
          if (!isBlockchainBacked || !row.intent) {
            return {
              id: row.payment.id,
              merchantId: row.payment.merchantId,
              reference: row.payment.reference,
              amountMinor: row.payment.amountMinor.toString(),
              currency: row.payment.currency,
              status: row.payment.status,
              provider: row.payment.provider,
              isBlockchainBacked: false,
              customerName: row.payment.customerName,
              customerEmail: row.payment.customerEmail,
              createdAt: row.payment.createdAt.toISOString(),
              updatedAt: row.payment.updatedAt.toISOString(),
              succeededAt: row.payment.succeededAt?.toISOString() ?? null,
              providerSessionStatus: row.providerSessionStatus ?? null,
              investigationRequired: row.providerSessionStatus === "reconciliation_required",
              crypto: null,
            };
          }

          const evidenceRows = evidenceByPaymentId.get(row.payment.id) ?? [];
          const preferred =
            evidenceRows.find((entry) => entry.confirmationState === "investigation_required") ??
            evidenceRows.find((entry) => entry.confirmationState === "confirmed") ??
            evidenceRows.find((entry) => entry.matchedExpectedAmount) ??
            evidenceRows[0];
          const fallbackTxHash = activeSubmissionByIntentId.get(row.intent.id) ?? null;
          const investigationRequired =
            row.providerSessionStatus === "reconciliation_required" ||
            evidenceRows.some((entry) => entry.confirmationState === "investigation_required");

          return {
            id: row.payment.id,
            merchantId: row.payment.merchantId,
            reference: row.payment.reference,
            amountMinor: row.payment.amountMinor.toString(),
            currency: row.payment.currency,
            status: row.payment.status,
            provider: row.payment.provider,
            isBlockchainBacked: true,
            customerName: row.payment.customerName,
            customerEmail: row.payment.customerEmail,
            createdAt: row.payment.createdAt.toISOString(),
            updatedAt: row.payment.updatedAt.toISOString(),
            succeededAt: row.payment.succeededAt?.toISOString() ?? null,
            providerSessionStatus: row.providerSessionStatus ?? null,
            investigationRequired,
            crypto: {
              networkName: LOCAL_CRYPTO_NETWORK_NAME,
              chainId: row.intent.chainId.toString(),
              chainInstanceId: row.intent.chainInstanceId,
              tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
              tokenAddress: row.intent.tokenAddress,
              receivingAddress: row.intent.receivingAddress,
              amountTokenAtomic: row.intent.amountTokenAtomic.toString(),
              amountTokenDisplay: formatTokenAtomic(row.intent.amountTokenAtomic),
              txHash: preferred?.txHash ?? fallbackTxHash,
              confirmationsObserved: preferred?.confirmationsObserved ?? 0,
              requiredConfirmations: row.intent.requiredConfirmations,
              confirmationState: preferred?.confirmationState ?? null,
              observedAt: preferred?.observedAt?.toISOString() ?? null,
              confirmedAt: preferred?.confirmedAt?.toISOString() ?? null,
              diagnosticCode: preferred?.diagnosticCode ?? null,
              evidenceCount: evidenceRows.length,
            },
          };
        });

        const confirmedTokenAtomic = BigInt(summaryRow?.confirmedTokenAtomic ?? "0");
        const total = totalRow?.total ?? 0;

        return {
          access: "authorized",
          value: cryptoOverviewResponseSchema.parse({
            merchantId,
            currency: "USD",
            network,
            summary: {
              confirmedVolumeMinor: summaryRow?.confirmedVolumeMinor ?? "0",
              confirmedTokenAtomic: confirmedTokenAtomic.toString(),
              confirmedTokenDisplay: formatTokenAtomic(confirmedTokenAtomic),
              confirmedCount: summaryRow?.confirmedCount ?? 0,
              pendingCount: summaryRow?.pendingCount ?? 0,
              processingCount: summaryRow?.processingCount ?? 0,
              pendingVolumeMinor: summaryRow?.pendingVolumeMinor ?? "0",
              investigationCount: summaryRow?.investigationCount ?? 0,
              blockchainBackedCount: summaryRow?.blockchainBackedCount ?? 0,
              seededSandboxCount: summaryRow?.seededSandboxCount ?? 0,
              totalCount: summaryRow?.totalCount ?? 0,
            },
            items,
            total,
            page: query.page,
            pageSize: query.pageSize,
            totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
          }),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async transition(
    merchantId: string,
    paymentId: string,
    nextStatus: PaymentStatus,
    occurredAt = new Date(),
  ) {
    return this.database.transaction(async (transaction) => {
      const [current] = await transaction
        .select()
        .from(payments)
        .where(and(eq(payments.id, paymentId), eq(payments.merchantId, merchantId)))
        .for("update")
        .limit(1);
      if (!current) throw new PaymentNotFoundError();
      if (!canTransitionPayment(current.status, nextStatus)) {
        throw new InvalidPaymentTransitionError(current.status, nextStatus);
      }
      const [updated] = await transaction
        .update(payments)
        .set({
          status: nextStatus,
          succeededAt: nextStatus === "succeeded" ? occurredAt : null,
          updatedAt: occurredAt,
        })
        .where(
          and(
            eq(payments.id, paymentId),
            eq(payments.merchantId, merchantId),
            eq(payments.status, current.status),
          ),
        )
        .returning();
      if (!updated) throw new InvalidPaymentTransitionError(current.status, nextStatus);
      await transaction.insert(paymentEvents).values({
        paymentId,
        previousStatus: current.status,
        newStatus: nextStatus,
        eventType: "status_changed",
        createdAt: occurredAt,
      });
      return toPaymentSummary(updated);
    });
  }
}
