import { z } from "zod";
import { JOB_NAMES } from "./constants.js";

const uuid = z.string().uuid();

export const paymentReconcilePayloadSchema = z
  .object({
    checkoutSessionId: uuid,
  })
  .strict();

export const sweepPayloadSchema = z
  .object({
    batchSize: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const providerRecoverPayloadSchema = z
  .object({
    checkoutSessionId: uuid,
  })
  .strict();

export type PaymentReconcilePayload = z.infer<typeof paymentReconcilePayloadSchema>;
export type SweepPayload = z.infer<typeof sweepPayloadSchema>;
export type ProviderRecoverPayload = z.infer<typeof providerRecoverPayloadSchema>;

export function parseJobPayload(name: string, data: unknown) {
  switch (name) {
    case JOB_NAMES.paymentReconcile:
      return {
        name: JOB_NAMES.paymentReconcile,
        data: paymentReconcilePayloadSchema.parse(data ?? {}),
      } as const;
    case JOB_NAMES.paymentReconcileSweep:
      return {
        name: JOB_NAMES.paymentReconcileSweep,
        data: sweepPayloadSchema.parse(data ?? {}),
      } as const;
    case JOB_NAMES.checkoutExpire:
      return {
        name: JOB_NAMES.checkoutExpire,
        data: sweepPayloadSchema.parse(data ?? {}),
      } as const;
    case JOB_NAMES.paymentFeeSync:
      return {
        name: JOB_NAMES.paymentFeeSync,
        data: sweepPayloadSchema.parse(data ?? {}),
      } as const;
    case JOB_NAMES.providerRecover:
      return {
        name: JOB_NAMES.providerRecover,
        data: providerRecoverPayloadSchema.parse(data ?? {}),
      } as const;
    default:
      throw new Error(`Unsupported job type: ${name}`);
  }
}
