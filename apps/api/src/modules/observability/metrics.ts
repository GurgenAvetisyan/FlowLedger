import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export type ServiceRole = "api" | "worker";

const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;
const JOB_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30, 60, 120] as const;
const AI_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120] as const;

export interface FlowLedgerMetrics {
  readonly registry: Registry;
  readonly serviceRole: ServiceRole;
  readonly httpRequestsTotal: Counter<"route" | "method" | "status_class">;
  readonly httpRequestDurationSeconds: Histogram<"route" | "method" | "status_class">;
  readonly serviceUp: Gauge;
  readonly dependencyUp: Gauge<"dependency">;
  readonly queueJobs: Gauge<"queue" | "state">;
  readonly jobDurationSeconds: Histogram<"queue" | "job" | "outcome">;
  readonly jobsTotal: Counter<"queue" | "job" | "outcome">;
  readonly reconciliationTotal: Counter<"provider" | "outcome">;
  readonly reconciliationDurationSeconds: Histogram<"provider" | "outcome">;
  readonly webhookTotal: Counter<"provider" | "outcome">;
  readonly cryptoVerificationTotal: Counter<"outcome">;
  readonly aiRequestsTotal: Counter<"surface" | "provider" | "outcome">;
  readonly aiRequestDurationSeconds: Histogram<"surface" | "provider" | "outcome">;
  readonly aiFallbacksTotal: Counter<"surface" | "provider">;
  readonly operationsTotal: Counter<"outcome">;
  readonly operationsDurationSeconds: Histogram<"outcome">;
  readonly operationsToolTotal: Counter<"outcome">;
  readonly workerHeartbeatFresh: Gauge | null;
}

let singleton: FlowLedgerMetrics | null = null;

export function getMetrics(): FlowLedgerMetrics | null {
  return singleton;
}

export function createMetrics(
  serviceRole: ServiceRole,
  enabled: boolean,
): FlowLedgerMetrics | null {
  if (!enabled) {
    singleton = null;
    return null;
  }
  if (singleton && singleton.serviceRole === serviceRole) {
    return singleton;
  }

  const registry = new Registry();
  registry.setDefaultLabels({ service: "flowledger", role: serviceRole });
  collectDefaultMetrics({
    register: registry,
    prefix: "flowledger_",
    labels: { role: serviceRole },
  });

  const metrics: FlowLedgerMetrics = {
    registry,
    serviceRole,
    httpRequestsTotal: new Counter({
      name: "flowledger_http_requests_total",
      help: "HTTP requests handled by the API",
      labelNames: ["route", "method", "status_class"] as const,
      registers: [registry],
    }),
    httpRequestDurationSeconds: new Histogram({
      name: "flowledger_http_request_duration_seconds",
      help: "HTTP request latency in seconds",
      labelNames: ["route", "method", "status_class"] as const,
      buckets: [...HTTP_BUCKETS],
      registers: [registry],
    }),
    serviceUp: new Gauge({
      name: "flowledger_service_up",
      help: "1 when the process considers itself available",
      registers: [registry],
    }),
    dependencyUp: new Gauge({
      name: "flowledger_dependency_up",
      help: "1 when a dependency health check succeeds",
      labelNames: ["dependency"] as const,
      registers: [registry],
    }),
    queueJobs: new Gauge({
      name: "flowledger_queue_jobs",
      help: "BullMQ job counts by queue and state",
      labelNames: ["queue", "state"] as const,
      registers: [registry],
    }),
    jobDurationSeconds: new Histogram({
      name: "flowledger_job_duration_seconds",
      help: "Background job execution duration",
      labelNames: ["queue", "job", "outcome"] as const,
      buckets: [...JOB_BUCKETS],
      registers: [registry],
    }),
    jobsTotal: new Counter({
      name: "flowledger_jobs_total",
      help: "Background jobs completed by outcome",
      labelNames: ["queue", "job", "outcome"] as const,
      registers: [registry],
    }),
    reconciliationTotal: new Counter({
      name: "flowledger_reconciliation_total",
      help: "Payment reconciliation attempts by provider and outcome",
      labelNames: ["provider", "outcome"] as const,
      registers: [registry],
    }),
    reconciliationDurationSeconds: new Histogram({
      name: "flowledger_reconciliation_duration_seconds",
      help: "Payment reconciliation duration",
      labelNames: ["provider", "outcome"] as const,
      buckets: [...JOB_BUCKETS],
      registers: [registry],
    }),
    webhookTotal: new Counter({
      name: "flowledger_webhook_total",
      help: "Webhook processing outcomes",
      labelNames: ["provider", "outcome"] as const,
      registers: [registry],
    }),
    cryptoVerificationTotal: new Counter({
      name: "flowledger_crypto_verification_total",
      help: "Crypto verification outcomes",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
    aiRequestsTotal: new Counter({
      name: "flowledger_ai_requests_total",
      help: "AI provider requests by surface and outcome",
      labelNames: ["surface", "provider", "outcome"] as const,
      registers: [registry],
    }),
    aiRequestDurationSeconds: new Histogram({
      name: "flowledger_ai_request_duration_seconds",
      help: "AI provider request latency",
      labelNames: ["surface", "provider", "outcome"] as const,
      buckets: [...AI_BUCKETS],
      registers: [registry],
    }),
    aiFallbacksTotal: new Counter({
      name: "flowledger_ai_fallbacks_total",
      help: "AI fallback activations",
      labelNames: ["surface", "provider"] as const,
      registers: [registry],
    }),
    operationsTotal: new Counter({
      name: "flowledger_operations_investigations_total",
      help: "Operations Agent investigation terminal outcomes",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
    operationsDurationSeconds: new Histogram({
      name: "flowledger_operations_investigation_duration_seconds",
      help: "Operations Agent investigation duration",
      labelNames: ["outcome"] as const,
      buckets: [...AI_BUCKETS],
      registers: [registry],
    }),
    operationsToolTotal: new Counter({
      name: "flowledger_operations_tool_total",
      help: "Operations Agent tool execution outcomes",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
    workerHeartbeatFresh:
      serviceRole === "worker"
        ? new Gauge({
            name: "flowledger_worker_heartbeat_fresh",
            help: "1 when the worker heartbeat is fresh",
            registers: [registry],
          })
        : null,
  };

  metrics.serviceUp.set(1);
  singleton = metrics;
  return metrics;
}

export function resetMetricsForTests(): void {
  singleton = null;
}

export async function renderMetrics(metrics: FlowLedgerMetrics | null): Promise<string> {
  if (!metrics) return "";
  return metrics.registry.metrics();
}

export function metricsContentType(metrics: FlowLedgerMetrics | null): string {
  if (!metrics) return "text/plain; charset=utf-8";
  return metrics.registry.contentType;
}

/** Bound provider labels to a small known set. */
export function boundedProviderLabel(provider: string): string {
  switch (provider) {
    case "local_simulator":
    case "local_crypto":
    case "stripe":
    case "sandbox":
    case "rules":
    case "ollama":
    case "openai_compatible":
      return provider;
    default:
      return "other";
  }
}

export function boundedOutcomeLabel(outcome: string): string {
  const normalized = outcome
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .slice(0, 48);
  return normalized.length > 0 ? normalized : "unknown";
}
