export const FLOWLEDGER_QUEUE_NAME = "flowledger-payments";
export const FLOWLEDGER_QUEUE_PREFIX = "flowledger:bull";

export const JOB_NAMES = {
  paymentReconcile: "payment.reconcile",
  paymentReconcileSweep: "payment.reconcile.sweep",
  checkoutExpire: "checkout.expire",
  paymentFeeSync: "payment.fee.sync",
  providerRecover: "provider.recover",
} as const;

export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

export const SCHEDULER_IDS = {
  paymentReconcileSweep: "scheduler:payment.reconcile.sweep",
  checkoutExpire: "scheduler:checkout.expire",
  paymentFeeSync: "scheduler:payment.fee.sync",
} as const;

export const DEFAULT_JOB_BATCH_SIZE = 25;
export const DEFAULT_JOB_ATTEMPTS = 5;
export const DEFAULT_JOB_BACKOFF_MS = 5_000;
export const DEFAULT_REMOVE_ON_COMPLETE = 100;
export const DEFAULT_REMOVE_ON_FAIL = 500;
