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
  paymentProviderSessions,
  payments,
} from "../../db/schema.js";
import {
  checkoutModeFor,
  DefiniteProviderError,
  type CheckoutProvider,
  type ProviderCheckoutRequest,
} from "../payment-providers/types.js";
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

function providerIdempotencyKey(providerId: string): string {
  return `${providerId}_checkout_${randomBytes(24).toString("base64url")}`;
}

function publicProviderStatus(
  status:
    | "creating"
    | "created"
    | "failed"
    | "indeterminate"
    | "reconciliation_required"
    | "expired",
) {
  return status === "expired" ? ("failed" as const) : status;
}

export function checkoutRequestFingerprint(customerEmail: string | null): string {
  return createHash("sha256").update(JSON.stringify({ customerEmail })).digest("hex");
}

function escapeSearch(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export class DrizzlePaymentLinkRepository implements PaymentLinkRepository {
  constructor(
    private readonly database: Db,
    private readonly checkoutProvider?: CheckoutProvider,
  ) {}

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
    return row
      ? toPublicPaymentLink(row.link, row.merchant, now, checkoutModeFor(this.checkoutProvider))
      : undefined;
  }

  async initiateCheckout(
    token: string,
    request: CheckoutRequest,
    now = new Date(),
  ): Promise<CheckoutResult> {
    const prepared = await this.database.transaction(async (transaction) => {
      const [row] = await transaction
        .select({ link: paymentLinks, merchantStatus: merchants.status })
        .from(paymentLinks)
        .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
        .where(eq(paymentLinks.publicToken, token))
        .for("update")
        .limit(1);
      if (!row) {
        return { kind: "result" as const, result: { outcome: "not_found" as const } };
      }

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
          return { kind: "result" as const, result: { outcome: "conflict" as const } };
        }
        if (this.checkoutProvider) {
          const [providerSession] = await transaction
            .select()
            .from(paymentProviderSessions)
            .where(eq(paymentProviderSessions.checkoutSessionId, existing.id))
            .limit(1);
          if (!providerSession)
            throw new Error("Provider checkout is missing its provider operation");
          if (
            providerSession.status === "created" ||
            providerSession.status === "failed" ||
            providerSession.status === "reconciliation_required" ||
            providerSession.status === "expired"
          ) {
            return {
              kind: "result" as const,
              result: {
                outcome: "existing" as const,
                value: toCheckoutInitiation(existing, {
                  mode: checkoutModeFor(this.checkoutProvider),
                  status: publicProviderStatus(providerSession.status),
                  redirectUrl:
                    providerSession.status === "created" ? providerSession.checkoutUrl : null,
                }),
              },
            };
          }
          const providerRequest: ProviderCheckoutRequest = {
            checkoutSessionId: existing.id,
            checkoutToken: existing.publicToken,
            paymentId: existing.paymentId,
            merchantId: existing.merchantId,
            title: row.link.title,
            amountMinor: existing.amountMinor,
            currency: "USD",
            customerEmail: existing.customerEmail,
            expiresAt: existing.expiresAt,
          };
          return {
            kind: "provider" as const,
            outcome: "existing" as const,
            checkout: existing,
            operationId: providerSession.id,
            idempotencyKey: providerSession.providerIdempotencyKey,
            providerRequest,
          };
        }
        return {
          kind: "result" as const,
          result: { outcome: "existing" as const, value: toCheckoutInitiation(existing) },
        };
      }

      if (row.merchantStatus !== "active" || effectiveLinkStatus(row.link, now) !== "active") {
        return { kind: "result" as const, result: { outcome: "unavailable" as const } };
      }

      const expiresAt = new Date(
        this.checkoutProvider
          ? now.getTime() + 32 * 60 * 1_000
          : Math.min(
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
          feeStatus:
            this.checkoutProvider?.id === "local_crypto"
              ? "not_applicable"
              : this.checkoutProvider
                ? "pending"
                : "not_applicable",
          currency: row.link.currency,
          status: "pending",
          paymentMethod: this.checkoutProvider
            ? this.checkoutProvider.id === "local_crypto"
              ? "crypto"
              : "card"
            : "unselected",
          provider: this.checkoutProvider?.id ?? "sandbox_checkout",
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
      if (!this.checkoutProvider) {
        return {
          kind: "result" as const,
          result: { outcome: "created" as const, value: toCheckoutInitiation(checkout) },
        };
      }
      const idempotencyKey = providerIdempotencyKey(this.checkoutProvider.id);
      const providerFingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            checkoutSessionId: checkout.id,
            paymentId: payment.id,
            merchantId: row.link.merchantId,
            title: row.link.title,
            amountMinor: row.link.amountMinor.toString(),
            currency: row.link.currency,
            customerEmail: request.customerEmail,
            expiresAt: expiresAt.toISOString(),
          }),
        )
        .digest("hex");
      const [providerOperation] = await transaction
        .insert(paymentProviderSessions)
        .values({
          checkoutSessionId: checkout.id,
          paymentId: payment.id,
          merchantId: row.link.merchantId,
          provider: this.checkoutProvider.id,
          providerIdempotencyKey: idempotencyKey,
          requestFingerprint: providerFingerprint,
          status: "creating",
          firstAttemptAt: now,
          lastAttemptAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!providerOperation) throw new Error("Provider operation insert returned no row");
      const providerRequest: ProviderCheckoutRequest = {
        checkoutSessionId: checkout.id,
        checkoutToken: checkout.publicToken,
        paymentId: payment.id,
        merchantId: row.link.merchantId,
        title: row.link.title,
        amountMinor: row.link.amountMinor,
        currency: "USD",
        customerEmail: request.customerEmail,
        expiresAt,
      };
      return {
        kind: "provider" as const,
        outcome: "created" as const,
        checkout,
        operationId: providerOperation.id,
        idempotencyKey,
        providerRequest,
      };
    });
    if (prepared.kind === "result") return prepared.result;
    return this.completeProviderCheckout(prepared);
  }

  private async completeProviderCheckout(prepared: {
    outcome: "created" | "existing";
    checkout: typeof checkoutSessions.$inferSelect;
    operationId: string;
    idempotencyKey: string;
    providerRequest: ProviderCheckoutRequest;
  }): Promise<CheckoutResult> {
    try {
      const providerSession = await this.checkoutProvider!.createCheckout(
        prepared.providerRequest,
        prepared.idempotencyKey,
      );
      if (
        providerSession.checkoutSessionId !== prepared.providerRequest.checkoutSessionId ||
        providerSession.paymentId !== prepared.providerRequest.paymentId ||
        providerSession.merchantId !== prepared.providerRequest.merchantId ||
        providerSession.amountMinor !== prepared.providerRequest.amountMinor ||
        providerSession.currency !== prepared.providerRequest.currency
      ) {
        throw new DefiniteProviderError("Provider checkout correlation did not match");
      }
      const mode = checkoutModeFor(this.checkoutProvider);
      try {
        await this.database
          .update(paymentProviderSessions)
          .set({
            status: "created",
            providerSessionId: providerSession.sessionId,
            providerPaymentIntentId: providerSession.paymentIntentId,
            checkoutUrl: providerSession.url,
            providerExpiresAt: providerSession.expiresAt,
            lastAttemptAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(paymentProviderSessions.id, prepared.operationId),
              or(
                eq(paymentProviderSessions.status, "creating"),
                eq(paymentProviderSessions.status, "indeterminate"),
              ),
            ),
          );
      } catch {
        await this.database
          .update(paymentProviderSessions)
          .set({
            status: "reconciliation_required",
            providerSessionId: providerSession.sessionId,
            providerPaymentIntentId: providerSession.paymentIntentId,
            checkoutUrl: providerSession.url,
            providerExpiresAt: providerSession.expiresAt,
            lastAttemptAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(paymentProviderSessions.id, prepared.operationId));
        return {
          outcome: prepared.outcome,
          value: toCheckoutInitiation(prepared.checkout, {
            mode,
            status: "reconciliation_required",
            redirectUrl: null,
          }),
        };
      }
      return {
        outcome: prepared.outcome,
        value: toCheckoutInitiation(prepared.checkout, {
          mode,
          status: "created",
          redirectUrl: providerSession.url,
        }),
      };
    } catch (error) {
      const attemptedAt = new Date();
      const mode = checkoutModeFor(this.checkoutProvider);
      if (error instanceof DefiniteProviderError) {
        await this.database.transaction(async (transaction) => {
          await transaction
            .update(paymentProviderSessions)
            .set({ status: "failed", lastAttemptAt: attemptedAt, updatedAt: attemptedAt })
            .where(eq(paymentProviderSessions.id, prepared.operationId));
          await transaction
            .update(payments)
            .set({ status: "failed", updatedAt: attemptedAt })
            .where(
              and(
                eq(payments.id, prepared.providerRequest.paymentId),
                eq(payments.status, "pending"),
              ),
            );
          await transaction.insert(paymentEvents).values({
            paymentId: prepared.providerRequest.paymentId,
            previousStatus: "pending",
            newStatus: "failed",
            eventType: "status_changed",
            createdAt: attemptedAt,
          });
        });
        return {
          outcome: prepared.outcome,
          value: toCheckoutInitiation(prepared.checkout, {
            mode,
            status: "failed",
            redirectUrl: null,
          }),
        };
      }
      await this.database
        .update(paymentProviderSessions)
        .set({
          status: "indeterminate",
          lastAttemptAt: attemptedAt,
          updatedAt: attemptedAt,
        })
        .where(eq(paymentProviderSessions.id, prepared.operationId));
      return {
        outcome: prepared.outcome,
        value: toCheckoutInitiation(prepared.checkout, {
          mode,
          status: "indeterminate",
          redirectUrl: null,
        }),
      };
    }
  }

  async publicStatus(token: string, now = new Date()): Promise<CheckoutPublicStatus | undefined> {
    const [row] = await this.database
      .select({
        checkout: checkoutSessions,
        payment: { status: payments.status },
        link: { title: paymentLinks.title },
        merchant: { name: merchants.name },
        providerStatus: paymentProviderSessions.status,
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
      .leftJoin(
        paymentProviderSessions,
        eq(paymentProviderSessions.checkoutSessionId, checkoutSessions.id),
      )
      .where(eq(checkoutSessions.publicToken, token))
      .limit(1);
    return row
      ? toCheckoutPublicStatus(
          row.checkout,
          row.payment,
          row.link,
          row.merchant,
          now,
          row.providerStatus ? publicProviderStatus(row.providerStatus) : "not_applicable",
        )
      : undefined;
  }

  async findCheckoutSessionIdByToken(token: string): Promise<string | undefined> {
    const [row] = await this.database
      .select({ id: checkoutSessions.id })
      .from(checkoutSessions)
      .where(eq(checkoutSessions.publicToken, token))
      .limit(1);
    return row?.id;
  }
}
