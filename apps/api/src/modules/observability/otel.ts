import { diag, DiagConsoleLogger, DiagLogLevel, trace } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

export interface OpenTelemetryRuntimeConfig {
  enabled: boolean;
  serviceName: string;
  serviceVersion: string;
  otlpEndpoint: string | undefined;
  sampleRatio: number;
}

let sdk: NodeSDK | null = null;
let started = false;

/**
 * Start OpenTelemetry. Exporter/setup failures are swallowed so payment processing stays available.
 */
export async function startOpenTelemetry(config: OpenTelemetryRuntimeConfig): Promise<void> {
  if (!config.enabled || started) return;
  try {
    if (process.env.OTEL_LOG_LEVEL === "debug") {
      diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);
    }

    const exporter = config.otlpEndpoint
      ? new OTLPTraceExporter({
          url: joinOtlpTracesUrl(config.otlpEndpoint),
          // Never attach auth headers from ambient env for the local sandbox collector.
          headers: {},
        })
      : undefined;

    sdk = new NodeSDK({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: config.serviceName,
        [ATTR_SERVICE_VERSION]: config.serviceVersion,
        "deployment.environment": process.env.NODE_ENV ?? "development",
      }),
      traceExporter: exporter,
      instrumentations: [
        getNodeAutoInstrumentations({
          "@opentelemetry/instrumentation-fs": { enabled: false },
          "@opentelemetry/instrumentation-dns": { enabled: false },
          "@opentelemetry/instrumentation-net": { enabled: false },
          "@opentelemetry/instrumentation-http": {
            enabled: true,
            headersToSpanAttributes: {
              client: { requestHeaders: [], responseHeaders: [] },
              server: { requestHeaders: [], responseHeaders: [] },
            },
            ignoreIncomingRequestHook: (request) => {
              const url = request.url ?? "";
              return url.startsWith("/metrics") || url.includes("/metrics");
            },
          },
          "@opentelemetry/instrumentation-express": { enabled: true },
          "@opentelemetry/instrumentation-pg": {
            enabled: true,
            enhancedDatabaseReporting: false,
          },
          "@opentelemetry/instrumentation-ioredis": { enabled: true },
          "@opentelemetry/instrumentation-redis": { enabled: false },
        }),
      ],
    });

    sdk.start();
    started = true;
  } catch {
    sdk = null;
    started = false;
  }
}

export async function shutdownOpenTelemetry(): Promise<void> {
  if (!sdk) return;
  const active = sdk;
  sdk = null;
  started = false;
  try {
    // Bound shutdown so a unreachable OTLP endpoint cannot hang process exit.
    await Promise.race([
      active.shutdown(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 1_000);
      }),
    ]);
  } catch {
    // Ignore shutdown exporter failures.
  }
}

export function getActiveTraceContext(): { traceId?: string; spanId?: string } {
  try {
    const span = trace.getActiveSpan();
    if (!span) return {};
    const context = span.spanContext();
    if (!context.traceId || context.traceId === "00000000000000000000000000000000") {
      return {};
    }
    return { traceId: context.traceId, spanId: context.spanId };
  } catch {
    return {};
  }
}

export function startAppSpan(name: string, attributes: Record<string, string> = {}) {
  try {
    const tracer = trace.getTracer("flowledger");
    return tracer.startSpan(name, { attributes });
  } catch {
    return null;
  }
}

function joinOtlpTracesUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/u, "");
  if (trimmed.endsWith("/v1/traces")) return trimmed;
  return `${trimmed}/v1/traces`;
}
