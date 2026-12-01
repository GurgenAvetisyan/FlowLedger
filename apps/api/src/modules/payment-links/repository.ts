import { createHash, randomBytes } from "node:crypto";
import { and, count, desc, eq, gt, ilike, isNull, lte, or, type SQL } from "drizzle-orm";
import {
  paymentLinkDetailsSchema,
  paymentLinkListResponseSchema,
  type CheckoutPublicStatus,
  type CreatePaymentLink,
  type PaymentLinkDetails,
  type PaymentLinkListQuery,
  type PaymentLinkListResponse,
  type PaymentLinkSummary,
  type PublicPaymentLink,
} from "@flowledger/shared";
import type { Database } from "../../db/client.js";
import {
  checkoutSessions,
  merchantMembers,
  merchants,
  paymentEvents,
  paymentLinks,
  payments,
} from "../../db/schema.js";
import { toPaymentSummary } from "../payments/dto.js";
import {
  effectiveLinkStatus,
  toCheckoutInitiation,
  toCheckoutPublicStatus,
  toPaymentLinkSummary,
  toPublicPaymentLink,
} from "./dto.js";
import type {
  CheckoutRequest,
  CheckoutResult,
  PaymentLinkAccess,
  PaymentLinkRepository,
  PaymentLinkResult,
} from "./types.js";

type Db = Database["db"];

function opaqueToken(): string {
  return randomBytes(24).toString("base64url");
}

function linkReference(): string {
  return `plink_${randomBytes(12).toString("hex")}`;
}

function paymentReference(): string {
  return `pay_checkout_${randomBytes(16).toString("hex")}`;
}

export function checkoutRequestFingerprint(customerEmail: string | null): string {
  return createHash("sha256").update(JSON.stringify({ customerEmail })).digest("hex");
}

function escapeSearch(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export class DrizzlePaymentLinkRepository implements PaymentLinkRepository {
  constructor(private readonly database: Db) {}

  private async access(
    database: Db,
    userId: string,
    merchantId: string,
    mutation: boolean,
  ): Promise<PaymentLinkAccess> {
    const [membership] = await database
      .select({ merchantStatus: merchants.status, role: merchantMembers.role })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)))
      .limit(1);
    if (!membership) return "not_found";
    if (membership.merchantStatus === "suspended") return "suspended";
    if (mutation && membership.role === "viewer") return "forbidden";
    return "authorized";
  }

  async list(
    userId: string,
    merchantId: string,
    query: PaymentLinkListQuery,
    now = new Date(),
  ): Promise<PaymentLinkResult<PaymentLinkListResponse>> {
    const access = await this.access(this.database, userId, merchantId, false);
    if (access !== "authorized") return { access };
    const conditions: Array<SQL | undefined> = [
      eq(paymentLinks.merchantId, merchantId),
      query.status === "deactivated" ? eq(paymentLinks.status, "deactivated") : undefined,
      query.status === "expired"
        ? and(eq(paymentLinks.status, "active"), lte(paymentLinks.expiresAt, now))
        : undefined,
      query.status === "active"
        ? and(
            eq(paymentLinks.status, "active"),
            or(isNull(paymentLinks.expiresAt), gt(paymentLinks.expiresAt, now)),
          )
        : undefined,
    ];
    if (query.search) {
      const pattern = `%${escapeSearch(query.search)}%`;
      conditions.push(
        or(ilike(paymentLinks.title, pattern), ilike(paymentLinks.reference, pattern)),
      );
    }
    const where = and(...conditions);
    return this.database.transaction(
      async (transaction) => {
        const [totalRow] = await transaction
          .select({ total: count() })
          .from(paymentLinks)
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, paymentLinks.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
          .where(and(where, eq(merchants.status, "active")));
        const rows = await transaction
          .select({ link: paymentLinks })
          .from(paymentLinks)
          .innerJoin(
            merchantMembers,
            and(
              eq(merchantMembers.merchantId, paymentLinks.merchantId),
              eq(merchantMembers.userId, userId),
            ),
          )
          .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
          .where(and(where, eq(merchants.status, "active")))
          .orderBy(desc(paymentLinks.createdAt), desc(paymentLinks.id))
          .limit(query.pageSize)
          .offset((query.page - 1) * query.pageSize);
        const total = totalRow?.total ?? 0;
        return {
          access: "authorized",
          value: paymentLinkListResponseSchema.parse({
            items: rows.map(({ link }) => toPaymentLinkSummary(link, now)),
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

  async create(
    userId: string,
    merchantId: string,
    input: CreatePaymentLink,
    now = new Date(),
  ): Promise<PaymentLinkResult<PaymentLinkSummary>> {
    const access = await this.access(this.database, userId, merchantId, true);
    if (access !== "authorized") return { access };
    const [link] = await this.database
      .insert(paymentLinks)
      .values({
        merchantId,
        reference: linkReference(),
        publicToken: opaqueToken(),
        title: input.title,
        description: input.description ?? null,
        amountMinor: BigInt(input.amountMinor),
        currency: input.currency,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!link) throw new Error("Payment link insert returned no row");
    return { access: "authorized", value: toPaymentLinkSummary(link, now) };
  }

  async detail(
    userId: string,
    merchantId: string,
    linkId: string,
    now = new Date(),
  ): Promise<PaymentLinkResult<PaymentLinkDetails | undefined>> {
    const access = await this.access(this.database, userId, merchantId, false);
    if (access !== "authorized") return { access };
    const [row] = await this.database
      .select({ link: paymentLinks })
      .from(paymentLinks)
      .innerJoin(
        merchantMembers,
        and(
          eq(merchantMembers.merchantId, paymentLinks.merchantId),
          eq(merchantMembers.userId, userId),
        ),
      )
      .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
      .where(
        and(
          eq(paymentLinks.id, linkId),
          eq(paymentLinks.merchantId, merchantId),
          eq(merchants.status, "active"),
        ),
      )
      .limit(1);
    if (!row) return { access: "authorized", value: undefined };
    const associated = await this.database
      .select({ payment: payments })
      .from(checkoutSessions)
      .innerJoin(
        payments,
        and(eq(payments.id, checkoutSessions.paymentId), eq(payments.merchantId, merchantId)),
      )
      .where(
        and(
          eq(checkoutSessions.paymentLinkId, linkId),
          eq(checkoutSessions.merchantId, merchantId),
        ),
      )
      .orderBy(desc(payments.createdAt), desc(payments.id))
      .limit(20);
    return {
      access: "authorized",
      value: paymentLinkDetailsSchema.parse({
        ...toPaymentLinkSummary(row.link, now),
        associatedPayments: associated.map(({ payment }) => toPaymentSummary(payment)),
      }),
    };
  }

  async deactivate(
    userId: string,
    merchantId: string,
    linkId: string,
    now = new Date(),
  ): Promise<PaymentLinkResult<PaymentLinkSummary | undefined>> {
    return this.database.transaction(async (transaction) => {
      const [membership] = await transaction
        .select({ merchantStatus: merchants.status, role: merchantMembers.role })
        .from(merchantMembers)
        .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
        .where(and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)))
        .limit(1);
      if (!membership) return { access: "not_found" };
      if (membership.merchantStatus === "suspended") return { access: "suspended" };
      if (membership.role === "viewer") return { access: "forbidden" };
      const [link] = await transaction
        .select()
        .from(paymentLinks)
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.merchantId, merchantId)))
        .for("update")
        .limit(1);
      if (!link) return { access: "authorized", value: undefined };
      if (link.status === "deactivated") {
        return { access: "authorized", value: toPaymentLinkSummary(link, now) };
      }
      const [updated] = await transaction
        .update(paymentLinks)
        .set({ status: "deactivated", deactivatedAt: now, updatedAt: now })
        .where(
          and(
            eq(paymentLinks.id, linkId),
            eq(paymentLinks.merchantId, merchantId),
            eq(paymentLinks.status, "active"),
          ),
        )
        .returning();
      if (!updated) throw new Error("Payment link deactivation lost its row lock");
      return { access: "authorized", value: toPaymentLinkSummary(updated, now) };
    });
  }

  async publicLink(token: string, now = new Date()): Promise<PublicPaymentLink | undefined> {
    const [row] = await this.database
      .select({ link: paymentLinks, merchant: merchants })
      .from(paymentLinks)
      .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
      .where(and(eq(paymentLinks.publicToken, token), eq(merchants.status, "active")))
      .limit(1);
    return row ? toPublicPaymentLink(row.link, row.merchant, now) : undefined;
  }

  async initiateCheckout(
    token: string,
    request: CheckoutRequest,
    now = new Date(),
  ): Promise<CheckoutResult> {
    return this.database.transaction(async (transaction) => {
      const [row] = await transaction
        .select({ link: paymentLinks, merchantStatus: merchants.status })
        .from(paymentLinks)
        .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
        .where(eq(paymentLinks.publicToken, token))
        .for("update")
        .limit(1);
      if (!row) return { outcome: "not_found" };

      const [existing] = await transaction
        .select()
        .from(checkoutSessions)
        .where(
          and(
            eq(checkoutSessions.paymentLinkId, row.link.id),
            eq(checkoutSessions.idempotencyKey, request.idempotencyKey),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.requestFingerprint !== request.requestFingerprint) {
          return { outcome: "conflict" };
        }
        return { outcome: "existing", value: toCheckoutInitiation(existing) };
      }

      if (row.merchantStatus !== "active" || effectiveLinkStatus(row.link, now) !== "active") {
        return { outcome: "unavailable" };
      }

      const expiresAt = new Date(
        Math.min(
          now.getTime() + 30 * 60 * 1_000,
          row.link.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY,
        ),
      );
      const [payment] = await transaction
        .insert(payments)
        .values({
          merchantId: row.link.merchantId,
          reference: paymentReference(),
          amountMinor: row.link.amountMinor,
          feeMinor: 0n,
          currency: row.link.currency,
          status: "pending",
          paymentMethod: "unselected",
          provider: "sandbox_checkout",
          customerEmail: request.customerEmail,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!payment) throw new Error("Checkout payment insert returned no row");
      await transaction.insert(paymentEvents).values({
        paymentId: payment.id,
        previousStatus: null,
        newStatus: "pending",
        eventType: "created",
        createdAt: now,
      });
      const [checkout] = await transaction
        .insert(checkoutSessions)
        .values({
          paymentLinkId: row.link.id,
          merchantId: row.link.merchantId,
          paymentId: payment.id,
          publicToken: opaqueToken(),
          idempotencyKey: request.idempotencyKey,
          requestFingerprint: request.requestFingerprint,
          customerEmail: request.customerEmail,
          amountMinor: row.link.amountMinor,
          currency: row.link.currency,
          expiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!checkout) throw new Error("Checkout session insert returned no row");
      return { outcome: "created", value: toCheckoutInitiation(checkout) };
    });
  }

  async publicStatus(token: string, now = new Date()): Promise<CheckoutPublicStatus | undefined> {
    const [row] = await this.database
      .select({
        checkout: checkoutSessions,
        payment: { status: payments.status },
        link: { title: paymentLinks.title },
        merchant: { name: merchants.name },
      })
      .from(checkoutSessions)
      .innerJoin(
        payments,
        and(
          eq(payments.id, checkoutSessions.paymentId),
          eq(payments.merchantId, checkoutSessions.merchantId),
        ),
      )
      .innerJoin(
        paymentLinks,
        and(
          eq(paymentLinks.id, checkoutSessions.paymentLinkId),
          eq(paymentLinks.merchantId, checkoutSessions.merchantId),
        ),
      )
      .innerJoin(merchants, eq(merchants.id, checkoutSessions.merchantId))
      .where(eq(checkoutSessions.publicToken, token))
      .limit(1);
    return row
      ? toCheckoutPublicStatus(row.checkout, row.payment, row.link, row.merchant, now)
      : undefined;
  }
}
