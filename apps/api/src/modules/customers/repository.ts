import { and, asc, count, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import {
  customerDetailResponseSchema,
  customerListResponseSchema,
  customerSummarySchema,
  paymentListResponseSchema,
  type CustomerDetailQuery,
  type CustomerDetailResponse,
  type CustomerListQuery,
  type CustomerListResponse,
} from "@flowledger/shared";
import type { Database } from "../../db/client.js";
import { merchantMembers, merchants, payments } from "../../db/schema.js";
import { toPaymentSummary } from "../payments/dto.js";
import type { MerchantAccess } from "../payments/types.js";
import type { CustomerRepository, CustomerResult } from "./types.js";

type Db = Database["db"];

function escapeSearch(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function toIsoDate(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class DrizzleCustomerRepository implements CustomerRepository {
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

  async list(
    userId: string,
    merchantId: string,
    query: CustomerListQuery,
  ): Promise<CustomerResult<CustomerListResponse>> {
    const access = await this.merchantAccess(this.database, userId, merchantId);
    if (access !== "authorized") return { access };

    return this.database.transaction(
      async (transaction) => {
        const tenantBase = and(
          eq(payments.merchantId, merchantId),
          eq(merchantMembers.userId, userId),
          eq(merchants.status, "active"),
        );

        const [anonymousRow] = await transaction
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
          .where(and(tenantBase, isNull(payments.customerEmail)));

        const searchPattern = query.search ? `%${escapeSearch(query.search)}%` : null;
        const havingCondition: SQL | undefined = searchPattern
          ? sql`(${payments.customerEmail} ilike ${searchPattern} escape '\\' or coalesce(bool_or(${payments.customerName} ilike ${searchPattern} escape '\\'), false))`
          : undefined;

        const confirmedVolumeExpr = sql<string>`coalesce(sum(${payments.amountMinor}) filter (where ${payments.status} = 'succeeded'), 0)`;
        const confirmedCountExpr = sql<number>`count(*) filter (where ${payments.status} = 'succeeded')::int`;
        const totalCountExpr = sql<number>`count(*)::int`;
        const lastPaymentAtExpr = sql<Date | string>`max(${payments.createdAt})`;
        const firstPaymentAtExpr = sql<Date | string>`min(${payments.createdAt})`;
        const latestNameExpr = sql<
          string | null
        >`(array_agg(${payments.customerName} order by ${payments.createdAt} desc, ${payments.id} desc) filter (where ${payments.customerName} is not null))[1]`;

        const groupedQuery = transaction
          .select({
            email: sql<string>`${payments.customerEmail}`,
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
          .where(and(tenantBase, isNotNull(payments.customerEmail)))
          .groupBy(payments.customerEmail)
          .having(havingCondition)
          .as("matched_customers");

        const [totalRow] = await transaction.select({ total: count() }).from(groupedQuery);

        const orderByPrimary =
          query.sort === "confirmed_volume"
            ? query.direction === "asc"
              ? sql`${confirmedVolumeExpr} asc`
              : sql`${confirmedVolumeExpr} desc`
            : query.sort === "payment_count"
              ? query.direction === "asc"
                ? sql`count(*) asc`
                : sql`count(*) desc`
              : query.sort === "email"
                ? query.direction === "asc"
                  ? asc(payments.customerEmail)
                  : desc(payments.customerEmail)
                : query.direction === "asc"
                  ? sql`${lastPaymentAtExpr} asc`
                  : sql`${lastPaymentAtExpr} desc`;

        const rows = await transaction
          .select({
            email: sql<string>`${payments.customerEmail}`,
            name: latestNameExpr,
            confirmedVolumeMinor: sql<string>`(${confirmedVolumeExpr})::text`,
            confirmedPaymentCount: confirmedCountExpr,
            totalPaymentCount: totalCountExpr,
            lastPaymentAt: lastPaymentAtExpr,
            firstPaymentAt: firstPaymentAtExpr,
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
          .where(and(tenantBase, isNotNull(payments.customerEmail)))
          .groupBy(payments.customerEmail)
          .having(havingCondition)
          .orderBy(orderByPrimary, asc(payments.customerEmail))
          .limit(query.pageSize)
          .offset((query.page - 1) * query.pageSize);

        const total = totalRow?.total ?? 0;

        return {
          access: "authorized",
          value: customerListResponseSchema.parse({
            merchantId,
            currency: "USD",
            items: rows.map((row) =>
              customerSummarySchema.parse({
                email: row.email,
                name: row.name ?? null,
                confirmedVolumeMinor: row.confirmedVolumeMinor,
                currency: "USD",
                confirmedPaymentCount: row.confirmedPaymentCount,
                totalPaymentCount: row.totalPaymentCount,
                lastPaymentAt: toIsoDate(row.lastPaymentAt),
                firstPaymentAt: toIsoDate(row.firstPaymentAt),
              }),
            ),
            total,
            page: query.page,
            pageSize: query.pageSize,
            totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
            anonymousPaymentCount: anonymousRow?.total ?? 0,
          }),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async detail(
    userId: string,
    merchantId: string,
    query: CustomerDetailQuery,
  ): Promise<CustomerResult<CustomerDetailResponse | undefined>> {
    const access = await this.merchantAccess(this.database, userId, merchantId);
    if (access !== "authorized") return { access };

    return this.database.transaction(
      async (transaction) => {
        const where = and(
          eq(payments.merchantId, merchantId),
          eq(merchantMembers.userId, userId),
          eq(merchants.status, "active"),
          eq(payments.customerEmail, query.email),
        );

        const [summary] = await transaction
          .select({
            email: sql<string>`${payments.customerEmail}`,
            name: sql<
              string | null
            >`(array_agg(${payments.customerName} order by ${payments.createdAt} desc, ${payments.id} desc) filter (where ${payments.customerName} is not null))[1]`,
            confirmedVolumeMinor: sql<string>`coalesce(sum(${payments.amountMinor}) filter (where ${payments.status} = 'succeeded'), 0)::text`,
            confirmedPaymentCount: sql<number>`count(*) filter (where ${payments.status} = 'succeeded')::int`,
            totalPaymentCount: sql<number>`count(*)::int`,
            lastPaymentAt: sql<Date | string>`max(${payments.createdAt})`,
            firstPaymentAt: sql<Date | string>`min(${payments.createdAt})`,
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
          .where(where)
          .groupBy(payments.customerEmail);

        if (!summary) return { access: "authorized", value: undefined };

        const paymentRows = await transaction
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
          .orderBy(desc(payments.createdAt), desc(payments.id))
          .limit(query.pageSize)
          .offset((query.page - 1) * query.pageSize);

        const total = summary.totalPaymentCount;

        return {
          access: "authorized",
          value: customerDetailResponseSchema.parse({
            merchantId,
            customer: {
              email: summary.email,
              name: summary.name ?? null,
              confirmedVolumeMinor: summary.confirmedVolumeMinor,
              currency: "USD",
              confirmedPaymentCount: summary.confirmedPaymentCount,
              totalPaymentCount: summary.totalPaymentCount,
              lastPaymentAt: toIsoDate(summary.lastPaymentAt),
              firstPaymentAt: toIsoDate(summary.firstPaymentAt),
            },
            payments: paymentListResponseSchema.parse({
              items: paymentRows.map(({ payment }) => toPaymentSummary(payment)),
              total,
              page: query.page,
              pageSize: query.pageSize,
              totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
            }),
          }),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }
}
