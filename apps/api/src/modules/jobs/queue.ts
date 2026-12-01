import { Queue, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { logSanitizedError } from "../../logger.js";
import {
  DEFAULT_JOB_ATTEMPTS,
  DEFAULT_JOB_BACKOFF_MS,
  DEFAULT_REMOVE_ON_COMPLETE,
  DEFAULT_REMOVE_ON_FAIL,
  FLOWLEDGER_QUEUE_NAME,
  FLOWLEDGER_QUEUE_PREFIX,
  JOB_NAMES,
  type JobName,
} from "./constants.js";
import type { PaymentReconcilePayload, ProviderRecoverPayload, SweepPayload } from "./payloads.js";

export interface PaymentJobQueueOptions {
  connection: Redis;
  logger: Logger;
  producerTimeoutMs: number;
  attempts?: number;
  backoffMs?: number;
  removeOnComplete?: number;
  removeOnFail?: number;
  prefix?: string;
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class PaymentJobQueue {
  readonly queue: Queue;
  private readonly defaultJobOptions: JobsOptions;

  constructor(private readonly options: PaymentJobQueueOptions) {
    this.defaultJobOptions = {
      attempts: options.attempts ?? DEFAULT_JOB_ATTEMPTS,
      backoff: {
        type: "exponential",
        delay: options.backoffMs ?? DEFAULT_JOB_BACKOFF_MS,
      },
      removeOnComplete: options.removeOnComplete ?? DEFAULT_REMOVE_ON_COMPLETE,
      removeOnFail: options.removeOnFail ?? DEFAULT_REMOVE_ON_FAIL,
    };
    this.queue = new Queue(FLOWLEDGER_QUEUE_NAME, {
      connection: options.connection,
      prefix: options.prefix ?? FLOWLEDGER_QUEUE_PREFIX,
      defaultJobOptions: this.defaultJobOptions,
    });
    this.queue.on("error", (error) => {
      logSanitizedError(options.logger, "BullMQ queue error", error);
    });
  }

  async add(
    name: JobName,
    data: PaymentReconcilePayload | ProviderRecoverPayload | SweepPayload,
    jobOptions: JobsOptions = {},
  ): Promise<string | undefined> {
    try {
      const job = await withTimeout(
        this.queue.add(name, data, {
          ...this.defaultJobOptions,
          ...jobOptions,
        }),
        this.options.producerTimeoutMs,
        "Queue producer timed out",
      );
      return job.id;
    } catch (error) {
      logSanitizedError(this.options.logger, "Failed to enqueue background job", error, {
        jobName: name,
      });
      throw error;
    }
  }

  enqueueReconcile(checkoutSessionId: string, jobId?: string): Promise<string | undefined> {
    return this.add(
      JOB_NAMES.paymentReconcile,
      { checkoutSessionId },
      jobId
        ? { jobId: `reconcile:${checkoutSessionId}:${jobId}` }
        : { jobId: `reconcile:${checkoutSessionId}` },
    );
  }

  enqueueRecover(checkoutSessionId: string): Promise<string | undefined> {
    return this.add(
      JOB_NAMES.providerRecover,
      { checkoutSessionId },
      { jobId: `recover:${checkoutSessionId}` },
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
