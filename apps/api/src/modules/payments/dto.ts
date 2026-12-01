import {
  paymentEventSchema,
  paymentSummarySchema,
  type PaymentEvent,
  type PaymentSummary,
} from "@flowledger/shared";
import type { paymentEvents, payments } from "../../db/schema.js";

type PaymentRow = typeof payments.$inferSelect;
type PaymentEventRow = typeof paymentEvents.$inferSelect;

export function toPaymentSummary(payment: PaymentRow): PaymentSummary {
  return paymentSummarySchema.parse({
    id: payment.id,
    merchantId: payment.merchantId,
    reference: payment.reference,
    amountMinor: payment.amountMinor.toString(),
    feeMinor: payment.feeStatus === "pending" ? null : payment.feeMinor.toString(),
    feeStatus: payment.feeStatus,
    netAmountMinor:
      payment.feeStatus === "pending" ? null : (payment.amountMinor - payment.feeMinor).toString(),
    currency: payment.currency,
    status: payment.status,
    paymentMethod: payment.paymentMethod,
    provider: payment.provider,
    customerName: payment.customerName,
    customerEmail: payment.customerEmail,
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
    succeededAt: payment.succeededAt?.toISOString() ?? null,
  });
}

export function toPaymentEvent(event: PaymentEventRow): PaymentEvent {
  return paymentEventSchema.parse({
    id: event.id,
    paymentId: event.paymentId,
    previousStatus: event.previousStatus,
    newStatus: event.newStatus,
    eventType: event.eventType,
    createdAt: event.createdAt.toISOString(),
  });
}
