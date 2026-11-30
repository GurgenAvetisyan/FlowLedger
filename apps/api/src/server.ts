import "dotenv/config";
import { parseEnv } from "./config.js";
import { createLogger, logSanitizedError } from "./logger.js";
import { createProductionRuntime } from "./startup.js";

const bootstrapLogger = createLogger();

async function main(): Promise<void> {
  const config = parseEnv(process.env);
  const { logger, runtime } = createProductionRuntime(config);

  await runtime.start();
  logger.info({ port: config.API_PORT }, "FlowLedger API listening");

  const shutdown = (signal: string) => {
    void runtime.shutdown(signal).catch((error: unknown) => {
      logSanitizedError(logger, "API shutdown failed", error);
      process.exitCode = 1;
    });
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

void main().catch((error: unknown) => {
  logSanitizedError(bootstrapLogger, "API startup failed", error);
  process.exitCode = 1;
});
