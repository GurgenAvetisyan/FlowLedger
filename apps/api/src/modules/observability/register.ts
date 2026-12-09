/**
 * Early OpenTelemetry registration entrypoint.
 * Loaded via `tsx --import` / `node --import` before application modules.
 *
 * Telemetry exporter failures must never prevent startup.
 */
import { startOpenTelemetry } from "./otel.js";

function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "true";
}

const enabled = readBoolean(process.env.OBSERVABILITY_ENABLED, false);
const role = process.env.OTEL_SERVICE_ROLE === "worker" ? "worker" : "api";
const serviceName =
  process.env.OTEL_SERVICE_NAME?.trim() ||
  (role === "worker" ? "flowledger-worker" : "flowledger-api");

void startOpenTelemetry({
  enabled,
  serviceName,
  serviceVersion: process.env.npm_package_version || "0.1.0",
  otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || undefined,
  sampleRatio: Number(process.env.OTEL_TRACES_SAMPLER_ARG ?? "1") || 1,
}).catch(() => {
  // Intentionally empty: observability must be best-effort.
});
