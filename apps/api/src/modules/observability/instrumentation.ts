import { context, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { boundedOutcomeLabel, boundedProviderLabel, getMetrics } from "./metrics.js";
import { startAppSpan } from "./otel.js";

function withSpan<T>(
  name: string,
  attributes: Record<string, string>,
  work: () => Promise<T>,
): Promise<T> {
  const span = startAppSpan(name, attributes);
  if (!span) return work();
  return context.with(trace.setSpan(context.active(), span), async () => {
    try {
      return await work();
    } catch (error) {
      span.recordException(error instanceof Error ? error : new Error("unknown"));
      span.setStatus({ code: SpanStatusCode.ERROR, message: "error" });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function recordJobResult(input: {
  queue: string;
  job: string;
  outcome: "success" | "failure" | "permanent_failure";
  durationSeconds: number;
}): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    const labels = {
      queue: input.queue,
      job: input.job,
      outcome: input.outcome,
    } as const;
    metrics.jobsTotal.inc(labels);
    metrics.jobDurationSeconds.observe(labels, Math.max(0, input.durationSeconds));
  } catch {
    // ignore
  }
}

export function recordReconciliation(input: {
  provider: string;
  outcome: string;
  durationSeconds: number;
}): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    const labels = {
      provider: boundedProviderLabel(input.provider),
      outcome: boundedOutcomeLabel(input.outcome),
    } as const;
    metrics.reconciliationTotal.inc(labels);
    metrics.reconciliationDurationSeconds.observe(labels, Math.max(0, input.durationSeconds));
  } catch {
    // ignore
  }
}

export function recordWebhook(provider: string, outcome: string): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    metrics.webhookTotal.inc({
      provider: boundedProviderLabel(provider),
      outcome: boundedOutcomeLabel(outcome),
    });
  } catch {
    // ignore
  }
}

export function recordCryptoVerification(outcome: string): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    metrics.cryptoVerificationTotal.inc({ outcome: boundedOutcomeLabel(outcome) });
  } catch {
    // ignore
  }
}

export function recordAiRequest(input: {
  surface: "insights" | "operations";
  provider: string;
  outcome: string;
  durationSeconds: number;
  fallbackUsed?: boolean;
}): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    const labels = {
      surface: input.surface,
      provider: boundedProviderLabel(input.provider),
      outcome: boundedOutcomeLabel(input.outcome),
    } as const;
    metrics.aiRequestsTotal.inc(labels);
    metrics.aiRequestDurationSeconds.observe(labels, Math.max(0, input.durationSeconds));
    if (input.fallbackUsed) {
      metrics.aiFallbacksTotal.inc({
        surface: input.surface,
        provider: boundedProviderLabel(input.provider),
      });
    }
  } catch {
    // ignore
  }
}

export function recordOperationsInvestigation(input: {
  outcome: string;
  durationSeconds?: number;
}): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    const outcome = boundedOutcomeLabel(input.outcome);
    metrics.operationsTotal.inc({ outcome });
    if (typeof input.durationSeconds === "number") {
      metrics.operationsDurationSeconds.observe({ outcome }, Math.max(0, input.durationSeconds));
    }
  } catch {
    // ignore
  }
}

export function recordOperationsTool(outcome: "executed" | "rejected"): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    metrics.operationsToolTotal.inc({ outcome });
  } catch {
    // ignore
  }
}

export function setQueueGauge(queue: string, state: string, value: number): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    metrics.queueJobs.set({ queue, state }, Math.max(0, value));
  } catch {
    // ignore
  }
}

export function setDependencyUp(dependency: "postgres" | "redis", up: boolean): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    metrics.dependencyUp.set({ dependency }, up ? 1 : 0);
  } catch {
    // ignore
  }
}

export function setWorkerHeartbeatFresh(fresh: boolean): void {
  const metrics = getMetrics();
  if (!metrics?.workerHeartbeatFresh) return;
  try {
    metrics.workerHeartbeatFresh.set(fresh ? 1 : 0);
  } catch {
    // ignore
  }
}

export function setServiceUp(up: boolean): void {
  const metrics = getMetrics();
  if (!metrics) return;
  try {
    metrics.serviceUp.set(up ? 1 : 0);
  } catch {
    // ignore
  }
}

export async function tracedReconciliation<T>(
  provider: string,
  work: () => Promise<T>,
): Promise<T> {
  return withSpan(
    "payment.reconcile",
    { "flowledger.provider": boundedProviderLabel(provider) },
    work,
  );
}

export async function tracedJob<T>(queue: string, job: string, work: () => Promise<T>): Promise<T> {
  return withSpan(`job.${job}`, { "messaging.destination": queue, "flowledger.job": job }, work);
}

export async function tracedAi<T>(
  surface: "insights" | "operations",
  provider: string,
  work: () => Promise<T>,
): Promise<T> {
  return withSpan(
    `ai.${surface}`,
    {
      "flowledger.ai.surface": surface,
      "flowledger.ai.provider": boundedProviderLabel(provider),
    },
    work,
  );
}

export type { Span };
