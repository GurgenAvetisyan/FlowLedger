import { createServer, type Server } from "node:http";
import type { Logger } from "pino";
import { logSanitizedError } from "../../logger.js";
import { getMetrics, metricsContentType, renderMetrics } from "./metrics.js";

export interface MetricsServerOptions {
  host: string;
  port: number;
  logger: Logger;
}

export interface MetricsServerHandle {
  close: () => Promise<void>;
}

/**
 * Dedicated loopback/internal metrics listener. Keep this off the public edge network.
 */
export function startMetricsServer(options: MetricsServerOptions): MetricsServerHandle {
  const server: Server = createServer((request, response) => {
    void (async () => {
      try {
        if (request.method !== "GET" || request.url?.split("?")[0] !== "/metrics") {
          response.statusCode = 404;
          response.end("Not found");
          return;
        }
        const metrics = getMetrics();
        const body = await renderMetrics(metrics);
        response.statusCode = 200;
        response.setHeader("Content-Type", metricsContentType(metrics));
        response.setHeader("Cache-Control", "no-store");
        response.end(body);
      } catch (error) {
        logSanitizedError(options.logger, "Metrics scrape handler failed", error);
        response.statusCode = 500;
        response.end("metrics unavailable");
      }
    })();
  });

  server.listen(options.port, options.host, () => {
    options.logger.info(
      { host: options.host, port: options.port },
      "Observability metrics endpoint listening",
    );
  });
  server.on("error", (error) => {
    logSanitizedError(options.logger, "Metrics server error", error);
  });

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
