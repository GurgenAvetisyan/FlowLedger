import {
  checkoutInitiationResponseSchema,
  checkoutPublicStatusSchema,
  paymentLinkSummarySchema,
  publicPaymentLinkSchema,
  type CheckoutInitiationResponse,
  type CheckoutPublicStatus,
  type PaymentLinkEffectiveStatus,
  type PaymentLinkSummary,
  type PublicPaymentLink,
} from "@flowledger/shared";
import type { checkoutSessions, merchants, paymentLinks, payments } from "../../db/schema.js";

type LinkRow = typeof paymentLinks.$inferSelect;
type CheckoutRow = typeof checkoutSessions.$inferSelect;
type PaymentRow = typeof payments.$inferSelect;
type MerchantRow = typeof merchants.$inferSelect;

export function effectiveLinkStatus(
  link: Pick<LinkRow, "status" | "expiresAt">,
  now: Date,
): PaymentLinkEffectiveStatus {
  if (link.status === "deactivated") return "deactivated";
  if (link.expiresAt && link.expiresAt <= now) return "expired";
  return "active";
}

export function toPaymentLinkSummary(link: LinkRow, now: Date): PaymentLinkSummary {
  return paymentLinkSummarySchema.parse({
    id: link.id,
    merchantId: link.merchantId,
    reference: link.reference,
    publicToken: link.publicToken,
    title: link.title,
    description: link.description,
    amountMinor: link.amountMinor.toString(),
    currency: link.currency,
    status: effectiveLinkStatus(link, now),
    expiresAt: link.expiresAt?.toISOString() ?? null,
    createdAt: link.createdAt.toISOString(),
    updatedAt: link.updatedAt.toISOString(),
    deactivatedAt: link.deactivatedAt?.toISOString() ?? null,
  });
}

export function toPublicPaymentLink(
  link: LinkRow,
  merchant: Pick<MerchantRow, "name">,
  now: Date,
  checkoutMode: "sandbox" | "stripe_test" | "local_simulator" | "local_crypto" = "local_simulator",
): PublicPaymentLink {
  return publicPaymentLinkSchema.parse({
    merchantName: merchant.name,
    title: link.title,
    description: link.description,
    amountMinor: link.amountMinor.toString(),
    currency: link.currency,
    status: effectiveLinkStatus(link, now),
    checkoutMode,
    expiresAt: link.expiresAt?.toISOString() ?? null,
  });
}

export function toCheckoutInitiation(
  checkout: CheckoutRow,
  provider: {
    mode: "sandbox" | "stripe_test" | "local_simulator" | "local_crypto";
    status:
      | "not_applicable"
      | "creating"
      | "created"
      | "failed"
      | "indeterminate"
      | "reconciliation_required";
    redirectUrl: string | null;
  } = { mode: "sandbox", status: "not_applicable", redirectUrl: null },
): CheckoutInitiationResponse {
  return checkoutInitiationResponseSchema.parse({
    checkoutToken: checkout.publicToken,
    status: "pending",
    expiresAt: checkout.expiresAt.toISOString(),
    mode: provider.mode,
    providerStatus: provider.status,
    redirectUrl: provider.redirectUrl,
  });
}

export function toCheckoutPublicStatus(
  checkout: CheckoutRow,
  payment: Pick<PaymentRow, "status">,
  link: Pick<LinkRow, "title">,
  merchant: Pick<MerchantRow, "name">,
  now: Date,
  providerStatus:
    | "not_applicable"
    | "creating"
    | "created"
    | "failed"
    | "indeterminate"
    | "reconciliation_required" = "not_applicable",
): CheckoutPublicStatus {
  const status =
    payment.status === "pending" && checkout.expiresAt <= now ? "expired" : payment.status;
  return checkoutPublicStatusSchema.parse({
    status,
    amountMinor: checkout.amountMinor.toString(),
    currency: checkout.currency,
    paymentTitle: link.title,
    merchantName: merchant.name,
    expiresAt: checkout.expiresAt.toISOString(),
    providerStatus,
  });
}
