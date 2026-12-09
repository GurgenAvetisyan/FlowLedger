import type { NextFunction, Request, RequestHandler, Response } from "express";
import { getMetrics } from "./metrics.js";
import { normalizeHttpRoute, statusClass } from "./route-normalize.js";

export function createHttpMetricsMiddleware(): RequestHandler {
  return (request: Request, response: Response, next: NextFunction) => {
    const metrics = getMetrics();
    if (!metrics || metrics.serviceRole !== "api") {
      next();
      return;
    }

    const started = process.hrtime.bigint();
    response.on("finish", () => {
      try {
        const elapsedNs = process.hrtime.bigint() - started;
        const durationSeconds = Number(elapsedNs) / 1e9;
        const route = normalizeHttpRoute(request.method, request.originalUrl || request.url);
        const method = request.method.toUpperCase();
        const status = statusClass(response.statusCode);
        const labels = { route, method, status_class: status } as const;
        metrics.httpRequestsTotal.inc(labels);
        metrics.httpRequestDurationSeconds.observe(labels, durationSeconds);
      } catch {
        // Metrics must never interrupt request completion.
      }
    });
    next();
  };
}
