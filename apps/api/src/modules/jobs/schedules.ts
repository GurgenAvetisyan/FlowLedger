import type { Queue } from "bullmq";
import type { Logger } from "pino";
import {
  DEFAULT_JOB_ATTEMPTS,
  DEFAULT_JOB_BACKOFF_MS,
  DEFAULT_REMOVE_ON_COMPLETE,
  DEFAULT_REMOVE_ON_FAIL,
  JOB_NAMES,
  SCHEDULER_IDS,
} from "./constants.js";

export interface JobScheduleConfig {
  reconcileSweepEveryMs: number;
  checkoutExpireEveryMs: number;
  feeSyncEveryMs: number;
  batchSize: number;
}

export async function registerJobSchedulers(
  queue: Queue,
  config: JobScheduleConfig,
  logger: Logger,
): Promise<void> {
  const templateOpts = {
    attempts: DEFAULT_JOB_ATTEMPTS,
    backoff: {
      type: "exponential" as const,
      delay: DEFAULT_JOB_BACKOFF_MS,
    },
    removeOnComplete: DEFAULT_REMOVE_ON_COMPLETE,
    removeOnFail: DEFAULT_REMOVE_ON_FAIL,
  };

  await queue.upsertJobScheduler(
    SCHEDULER_IDS.paymentReconcileSweep,
    { every: config.reconcileSweepEveryMs },
    {
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: config.batchSize },
      opts: templateOpts,
    },
  );

  await queue.upsertJobScheduler(
    SCHEDULER_IDS.checkoutExpire,
    { every: config.checkoutExpireEveryMs },
    {
      name: JOB_NAMES.checkoutExpire,
      data: { batchSize: config.batchSize },
      opts: templateOpts,
    },
  );

  await queue.upsertJobScheduler(
    SCHEDULER_IDS.paymentFeeSync,
    { every: config.feeSyncEveryMs },
    {
      name: JOB_NAMES.paymentFeeSync,
      data: { batchSize: config.batchSize },
      opts: templateOpts,
    },
  );

  logger.info(
    {
      reconcileSweepEveryMs: config.reconcileSweepEveryMs,
      checkoutExpireEveryMs: config.checkoutExpireEveryMs,
      feeSyncEveryMs: config.feeSyncEveryMs,
      batchSize: config.batchSize,
    },
    "Registered BullMQ job schedulers",
  );
}
