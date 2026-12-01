import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { FLOWLEDGER_QUEUE_NAME, FLOWLEDGER_QUEUE_PREFIX } from "./constants.js";

export interface QueueOpsOptions {
  connection: Redis;
  prefix?: string;
}

export function createOpsQueue(options: QueueOpsOptions): Queue {
  return new Queue(FLOWLEDGER_QUEUE_NAME, {
    connection: options.connection,
    prefix: options.prefix ?? FLOWLEDGER_QUEUE_PREFIX,
  });
}

export async function getQueueCounts(queue: Queue) {
  return queue.getJobCounts("waiting", "active", "completed", "failed", "delayed");
}

export async function listFailedJobs(queue: Queue, start = 0, end = 19) {
  const jobs = await queue.getFailed(start, end);
  return jobs.map((job) => ({
    id: job.id,
    name: job.name,
    attemptsMade: job.attemptsMade,
    failedReason: sanitizeFailureReason(job.failedReason),
    timestamp: job.timestamp,
    finishedOn: job.finishedOn ?? null,
  }));
}

export async function retryFailedJob(queue: Queue, jobId: string): Promise<void> {
  const job = await queue.getJob(jobId);
  if (!job) {
    throw new Error(`Job ${jobId} was not found`);
  }
  const state = await job.getState();
  if (state !== "failed") {
    throw new Error(`Job ${jobId} is not failed (state=${state})`);
  }
  await job.retry();
}

function sanitizeFailureReason(reason: string | undefined): string {
  if (!reason) return "unknown";
  return reason
    .replace(/sk_test_[A-Za-z0-9]+/g, "[REDACTED]")
    .replace(/whsec_[A-Za-z0-9]+/g, "[REDACTED]")
    .replace(/cs_(test|sim)_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .slice(0, 500);
}
