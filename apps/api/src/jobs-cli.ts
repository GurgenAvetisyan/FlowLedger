import "dotenv/config";
import { parseEnv } from "./config.js";
import { createLogger, logSanitizedError } from "./logger.js";
import { createBullMqConnection } from "./modules/jobs/connection.js";
import { isWorkerHealthFresh, readWorkerHealth } from "./modules/jobs/health.js";
import {
  createOpsQueue,
  getQueueCounts,
  listFailedJobs,
  retryFailedJob,
} from "./modules/jobs/ops.js";

async function main(): Promise<void> {
  const [command, argument] = process.argv.slice(2);
  const config = parseEnv(process.env);
  const logger = createLogger(config.LOG_LEVEL);

  if (!command || command === "help" || command === "--help") {
    process.stdout.write(
      [
        "FlowLedger background-job operations",
        "",
        "Usage:",
        "  pnpm --filter @flowledger/api jobs:status",
        "  pnpm --filter @flowledger/api jobs:failed",
        "  pnpm --filter @flowledger/api jobs:retry -- <jobId>",
        "  pnpm --filter @flowledger/api jobs:health",
        "",
      ].join("\n"),
    );
    return;
  }

  if (command === "health") {
    const health = await readWorkerHealth();
    const fresh = isWorkerHealthFresh(health);
    process.stdout.write(
      `${JSON.stringify(
        health ? { ...health, fresh } : { status: "unknown", fresh: false },
        null,
        2,
      )}\n`,
    );
    if (!fresh) process.exitCode = 1;
    return;
  }

  const connection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  await connection.connect();
  const queue = createOpsQueue({ connection });

  try {
    if (command === "status") {
      const counts = await getQueueCounts(queue);
      process.stdout.write(`${JSON.stringify(counts, null, 2)}\n`);
      return;
    }
    if (command === "failed") {
      const failed = await listFailedJobs(queue);
      process.stdout.write(`${JSON.stringify(failed, null, 2)}\n`);
      return;
    }
    if (command === "retry") {
      if (!argument) {
        throw new Error("jobs:retry requires an explicit failed job id");
      }
      await retryFailedJob(queue, argument);
      logger.info({ jobId: argument }, "Requested retry for failed job");
      process.stdout.write(`Retry requested for ${argument}\n`);
      return;
    }
    throw new Error(`Unknown jobs command: ${command}`);
  } finally {
    await queue.close();
    await connection.quit();
  }
}

void main().catch((error: unknown) => {
  const logger = createLogger();
  logSanitizedError(logger, "jobs CLI failed", error);
  process.exitCode = 1;
});
