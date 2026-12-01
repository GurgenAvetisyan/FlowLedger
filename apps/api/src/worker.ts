import "dotenv/config";
import { parseEnv } from "./config.js";
import { createLogger, logSanitizedError } from "./logger.js";
import { createWorkerRuntime } from "./modules/jobs/worker-runtime.js";

const bootstrapLogger = createLogger();

async function main(): Promise<void> {
  const config = parseEnv(process.env);
  const runtime = await createWorkerRuntime(config);

  const shutdown = (signal: string) => {
    void runtime.shutdown(signal).catch((error: unknown) => {
      logSanitizedError(runtime.logger, "Worker shutdown failed", error);
      process.exitCode = 1;
    });
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

void main().catch((error: unknown) => {
  logSanitizedError(bootstrapLogger, "Worker startup failed", error);
  process.exitCode = 1;
});
