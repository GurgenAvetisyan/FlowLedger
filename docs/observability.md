# Observability

FlowLedger ships an optional local observability stack based on Prometheus, Grafana,
OpenTelemetry Collector, and Grafana Tempo. Metrics and traces are best-effort: exporter
failures must never interrupt API or payment-worker availability.

## Architecture

```text
API (:3001 public, :9464 metrics/internal)
Worker (:9465 metrics/internal)
        | scrape                    | OTLP/HTTP
        v                           v
   Prometheus <-------------- OpenTelemetry Collector ----> Tempo
        ^
        |
     Grafana (:3000 loopback)
```

- Application metrics are exposed only on the Docker `internal` network.
- Grafana is published on loopback (`127.0.0.1:3000` by default).
- Trace payloads redact auth headers, cookies, CSRF tokens, SQL parameters, prompts, and questions.
- Metric labels are low-cardinality. Merchant IDs, emails, payment IDs, transaction hashes,
  prompts, and raw error messages are never used as labels.

## Local startup

Default application startup is unchanged:

```sh
docker compose up -d
```

Start the observability profile (with app services already running or together):

```sh
export OBSERVABILITY_ENABLED=true
export OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
docker compose --profile observability up -d
docker compose up -d --no-deps --force-recreate api worker
```

Stop observability services without stopping the app:

```sh
docker compose --profile observability stop
```

## Grafana access

- URL: `http://127.0.0.1:3000`
- Default credentials (local sandbox only): user `admin`, password `flowledger-local`
  (override with `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD`)

Provisioned dashboards:

1. **FlowLedger Application Overview** — request rate, latency percentiles, error rate,
   service availability, CPU, memory.
2. **FlowLedger Payments and Background Jobs** — reconciliation, queue backlog, failures,
   worker heartbeat, webhooks, crypto verification.
3. **FlowLedger AI and Operations** — AI request/latency/fallback, agent outcomes, tools,
   timeouts/cancellations.

## Metric definitions

| Metric                                                      | Meaning                                               |
| ----------------------------------------------------------- | ----------------------------------------------------- |
| `flowledger_http_requests_total`                            | HTTP requests by route template, method, status class |
| `flowledger_http_request_duration_seconds`                  | HTTP latency histogram                                |
| `flowledger_service_up`                                     | Process availability gauge                            |
| `flowledger_dependency_up`                                  | Postgres/Redis readiness                              |
| `flowledger_queue_jobs`                                     | BullMQ waiting/active/failed/delayed counts           |
| `flowledger_jobs_total` / `flowledger_job_duration_seconds` | Job outcomes and duration                             |
| `flowledger_reconciliation_*`                               | Provider reconciliation outcomes/duration             |
| `flowledger_webhook_total`                                  | Webhook processing outcomes                           |
| `flowledger_crypto_verification_total`                      | Crypto verification outcomes                          |
| `flowledger_ai_*`                                           | AI request/latency/fallback                           |
| `flowledger_operations_*`                                   | Operations Agent investigations and tools             |
| `flowledger_worker_heartbeat_fresh`                         | Worker heartbeat freshness                            |
| `flowledger_process_*` / `flowledger_nodejs_*`              | Default Node process collectors                       |

## Trace correlation

Structured logs include `trace_id` and `span_id` when an active OpenTelemetry span exists.
In Grafana Tempo, search by service name `flowledger-api` or `flowledger-worker`, then match
the printed `trace_id` from API/worker logs.

## Alert interpretation

Prometheus rule file `observability/prometheus/alerts.yml` defines sandbox-default alerts
for API/worker availability, dependency health, elevated 5xx ratio, high p95 latency, queue
backlog, job failures, and AI fallback rate.

All thresholds are labeled `environment=sandbox` and are **not** validated production SLOs.

## Security and resources

- Metrics ports are not published to the host.
- Compose applies `mem_limit`/`cpus` to Prometheus, Tempo, Collector, and Grafana.
- Prometheus retention: 24h / 512MB.
- Tempo block retention: 24h.
- Do not commit production Grafana credentials. Local defaults are for sandbox only.

## Future GCP deployment compatibility

The same components map cleanly to managed services later:

- Prometheus metrics → Google Managed Prometheus or Prometheus on GKE + Cloud Monitoring.
- OTLP traces → Google Cloud Trace via an OpenTelemetry Collector gateway.
- Grafana → Grafana Cloud or self-hosted Grafana reading Cloud Monitoring/Trace.

Keep label cardinality rules and redaction policies unchanged when migrating.
