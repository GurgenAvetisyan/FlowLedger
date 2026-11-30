import { createServer, type Server } from "node:http";
import type { Express } from "express";
import type { Logger } from "pino";
import { logSanitizedError } from "./logger.js";

export interface RuntimeInfrastructure {
  database: { close: () => Promise<unknown> };
  redis: { connect: () => Promise<unknown>; close: () => Promise<unknown> };
}

export interface RuntimeOptions extends RuntimeInfrastructure {
  app: Express;
  port: number;
  shutdownTimeoutMs: number;
  logger: Logger;
  serverFactory?: (app: Express) => Server;
}

function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Operation timed out")), timeoutMs);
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

export function createRuntime(options: RuntimeOptions) {
  const server = options.serverFactory?.(options.app) ?? createServer(options.app);
  let startPromise: Promise<void> | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const start = (): Promise<void> => {
    if (startPromise) return startPromise;
    startPromise = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("error", onError);
        reject(error);
      };
      server.once("error", onError);
      server.listen(options.port, () => {
        server.off("error", onError);
        resolve();
        void options.redis.connect().catch((error: unknown) => {
          logSanitizedError(options.logger, "Redis startup connection unavailable", error);
        });
      });
    });
    return startPromise;
  };

  const shutdown = (reason = "shutdown"): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    options.logger.info({ reason }, "Shutting down API runtime");

    shutdownPromise = (async () => {
      const closeHttp = new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });

      let results: PromiseSettledResult<unknown>[];
      try {
        results = await bounded(
          Promise.allSettled([closeHttp, options.database.close(), options.redis.close()]),
          options.shutdownTimeoutMs,
        );
      } catch (error) {
        server.closeAllConnections();
        logSanitizedError(options.logger, "Runtime shutdown deadline exceeded", error);
        throw new Error("Runtime shutdown deadline exceeded", { cause: error });
      }

      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failure) {
        logSanitizedError(options.logger, "Runtime shutdown incomplete", failure.reason);
        throw new Error("Runtime shutdown incomplete", { cause: failure.reason });
      }
    })();

    return shutdownPromise;
  };

  return { server, start, shutdown };
}

export type Runtime = ReturnType<typeof createRuntime>;
