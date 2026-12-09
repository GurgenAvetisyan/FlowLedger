import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import type { AppConfig } from "../../config.js";
import { createDatabase } from "../../db/client.js";
import { createLogger, logSanitizedError } from "../../logger.js";
import { createProviderRegistry } from "../../startup.js";
import { InsightsRedisCache } from "../insights/cache.js";
import {
  FLOWLEDGER_INSIGHTS_QUEUE_NAME,
  InsightsJobHandlers,
  InsightsJobQueue,
  registerInsightsScheduler,
} from "../insights/jobs.js";
import { createInsightsProviderBundle } from "../insights/providers/factory.js";
import { DrizzleInsightsRepository } from "../insights/repository.js";
import { InsightsService } from "../insights/service.js";
import { InsightsTelemetry } from "../insights/telemetry.js";
import {
  createIORedisKeyValueStore,
  SimulatorCoordinationStore,
} from "../payment-providers/simulator/coordination.js";
import { ProviderReconciliationService } from "../payment-providers/reconciliation-service.js";
import { ProviderWebhookService } from "../payment-providers/webhook-service.js";
import { createBullMqConnection } from "./connection.js";
import {
  DEFAULT_JOB_ATTEMPTS,
  DEFAULT_JOB_BACKOFF_MS,
  DEFAULT_REMOVE_ON_COMPLETE,
  DEFAULT_REMOVE_ON_FAIL,
  FLOWLEDGER_QUEUE_NAME,
  FLOWLEDGER_QUEUE_PREFIX,
  JOB_NAMES,
} from "./constants.js";
import { JobDiscoveryService } from "./discovery.js";
import { PaymentJobHandlers } from "./handlers.js";
import {
  DEFAULT_WORKER_HEALTH_MAX_AGE_MS,
  publishWorkerHealthToRedis,
  writeWorkerHealth,
  type WorkerHealthSnapshot,
} from "./health.js";
import { DistributedOperationsConcurrencyLimiter } from "../operations-agent/concurrency.js";
import {
  OperationsJobHandler,
  OperationsJobQueue,
  reconcileOperationsQueue,
} from "../operations-agent/jobs.js";
import { createOperationsProviderBundle } from "../operations-agent/providers/factory.js";
import { DrizzleOperationsRepository } from "../operations-agent/repository.js";
import { OperationsTelemetry } from "../operations-agent/telemetry.js";
import {
  createOperationsToolRegistry,
  FLOWLEDGER_OPERATIONS_QUEUE_NAME,
} from "../operations-agent/tools/collectors.js";
import { getQueueCounts, createOpsQueue } from "./ops.js";
import { PaymentJobQueue } from "./queue.js";
import { registerJobSchedulers } from "./schedules.js";
import {
  createMetrics,
  setQueueGauge,
  setServiceUp,
  setWorkerHeartbeatFresh,
  startMetricsServer,
  type MetricsServerHandle,
} from "../observability/index.js";

const HEALTH_HEARTBEAT_INTERVAL_MS = Math.max(
  5_000,
  Math.floor(DEFAULT_WORKER_HEALTH_MAX_AGE_MS / 2),
);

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

function createIORedisCacheClient(client: Redis) {
  return {
    get: (key: string) => client.get(key),
    set: (key: string, value: string, options: { PX: number }) =>
      client.set(key, value, "PX", options.PX),
    del: (key: string) => client.del(key),
    eval: (script: string, options: { keys: string[]; arguments: string[] }) =>
      client.eval(script, options.keys.length, ...options.keys, ...options.arguments),
  };
}

export async function createWorkerRuntime(config: AppConfig) {
  const logger = createLogger(config.LOG_LEVEL);
  const startedAt = new Date().toISOString();
  let status: WorkerHealthSnapshot["status"] = "starting";
  let lastSuccessfulSweepAt: string | null = null;

  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });

  const producerConnection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  const workerConnection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
  });
  const insightsWorkerConnection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
  });
  const operationsWorkerConnection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
  });

  await producerConnection.connect();
  await workerConnection.connect();
  await insightsWorkerConnection.connect();
  await operationsWorkerConnection.connect();

  const coordination = new SimulatorCoordinationStore(
    createIORedisKeyValueStore(producerConnection),
  );
  const { registry: providerRegistry, defaultProvider } = createProviderRegistry(
    config,
    database.db,
    coordination,
  );
  const multiProviderEnabled = config.JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED;
  const webhookService = new ProviderWebhookService(database.db, providerRegistry);
  const reconciliation = new ProviderReconciliationService(
    database.db,
    providerRegistry,
    webhookService,
    multiProviderEnabled
      ? {}
      : {
          escalatePermanentErrors: false,
          escalateUnconfiguredProviders: false,
        },
  );
  // Multi-provider discovery is explicitly gated by JOB_MULTI_PROVIDER_RECONCILIATION_ENABLED
  // so unreviewed historical live records are not mutated before remediation approval.
  const discovery = new JobDiscoveryService(
    database.db,
    multiProviderEnabled ? null : defaultProvider.id,
  );
  const handlers = new PaymentJobHandlers({
    database: database.db,
    discovery,
    reconciliation,
    logger,
    defaultBatchSize: config.JOB_BATCH_SIZE,
    escalateExhaustedRetries: multiProviderEnabled,
  });

  const jobQueue = new PaymentJobQueue({
    connection: producerConnection,
    logger,
    producerTimeoutMs: config.JOB_PRODUCER_TIMEOUT_MS,
    attempts: config.JOB_ATTEMPTS,
    backoffMs: config.JOB_BACKOFF_MS,
    removeOnComplete: config.JOB_REMOVE_ON_COMPLETE,
    removeOnFail: config.JOB_REMOVE_ON_FAIL,
  });

  await registerJobSchedulers(
    jobQueue.queue,
    {
      reconcileSweepEveryMs: config.JOB_RECONCILE_SWEEP_EVERY_MS,
      checkoutExpireEveryMs: config.JOB_CHECKOUT_EXPIRE_EVERY_MS,
      feeSyncEveryMs: config.JOB_FEE_SYNC_EVERY_MS,
      batchSize: config.JOB_BATCH_SIZE,
    },
    logger,
  );

  const insightsJobQueue = new InsightsJobQueue({
    connection: producerConnection,
    logger,
    producerTimeoutMs: config.JOB_PRODUCER_TIMEOUT_MS,
    removeOnComplete: config.JOB_REMOVE_ON_COMPLETE,
    removeOnFail: config.JOB_REMOVE_ON_FAIL,
  });
  const insightsRepository = new DrizzleInsightsRepository(database.db);
  const insightsCacheClient = createIORedisCacheClient(producerConnection);
  const insightsCache = new InsightsRedisCache(
    insightsCacheClient,
    config.INSIGHTS_CACHE_TTL_SECONDS,
    config.REDIS_OPERATION_TIMEOUT_MS,
    Math.min(config.INSIGHTS_REQUEST_TIMEOUT_MS + 5_000, 125_000),
  );
  const insightsTelemetry = new InsightsTelemetry(config.INSIGHTS_PROVIDER);
  const { configuredProvider: insightsProvider, rulesProvider: insightsRulesProvider } =
    createInsightsProviderBundle(config, {
      redis: insightsCacheClient,
      redisOperationTimeoutMs: config.REDIS_OPERATION_TIMEOUT_MS,
    });
  const insightsService = new InsightsService({
    repository: insightsRepository,
    configuredProvider: insightsProvider,
    rulesProvider: insightsRulesProvider,
    cache: insightsCache,
    telemetry: insightsTelemetry,
    logger,
    cacheTtlSeconds: config.INSIGHTS_CACHE_TTL_SECONDS,
    maxQuestionLength: config.INSIGHTS_MAX_QUESTION_LENGTH,
    jobEnqueuer: insightsJobQueue,
  });
  const insightsHandlers = new InsightsJobHandlers({
    service: insightsService,
    repository: insightsRepository,
    queue: insightsJobQueue,
    logger,
    defaultBatchSize: config.JOB_BATCH_SIZE,
  });

  await registerInsightsScheduler(
    insightsJobQueue.queue,
    config.INSIGHTS_REFRESH_EVERY_MS,
    config.JOB_BATCH_SIZE,
    logger,
  );

  const opsQueue = createOpsQueue({ connection: producerConnection });

  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const operationsRepository = new DrizzleOperationsRepository(database.db);
  const operationsJobQueue = new OperationsJobQueue({
    connection: producerConnection,
    logger,
    producerTimeoutMs: config.JOB_PRODUCER_TIMEOUT_MS,
    removeOnComplete: config.JOB_REMOVE_ON_COMPLETE,
    removeOnFail: config.JOB_REMOVE_ON_FAIL,
  });
  // Lease-safe recovery: only marks genuinely stale/orphaned running rows (never healthy peer workers).
  const startupRecovery = await reconcileOperationsQueue(operationsRepository, operationsJobQueue, {
    ownershipLeaseMs: config.OPERATIONS_AGENT_OWNERSHIP_LEASE_MS,
    logger,
  }).catch(() => ({ interruptedRunning: 0, rediscoveredQueued: 0, expiredQueued: 0 }));
  if (
    startupRecovery.interruptedRunning > 0 ||
    startupRecovery.rediscoveredQueued > 0 ||
    startupRecovery.expiredQueued > 0
  ) {
    logger.warn(startupRecovery, "Completed lease-safe operations queue recovery on startup");
  }
  const operationsTelemetry = new OperationsTelemetry();
  const { configuredProvider: operationsProvider, fallbackProvider: operationsFallbackProvider } =
    createOperationsProviderBundle(config);
  const operationsToolRegistry = createOperationsToolRegistry({
    config,
    database,
    redis: producerConnection,
    queueConnection: producerConnection,
    appVersion: "0.1.0",
    processStartedAt: new Date(startedAt),
  });
  const operationsConcurrencyLimiter = new DistributedOperationsConcurrencyLimiter(
    producerConnection,
    {
      globalLimit: config.OPERATIONS_AGENT_GLOBAL_CONCURRENCY,
      operatorLimit: config.OPERATIONS_AGENT_OPERATOR_CONCURRENCY,
      leaseTtlMs: Math.max(
        config.OPERATIONS_AGENT_OWNERSHIP_LEASE_MS,
        config.OPERATIONS_AGENT_TIMEOUT_MS + 15_000,
      ),
      redisTimeoutMs: config.REDIS_OPERATION_TIMEOUT_MS,
      ...(config.OPERATIONS_AGENT_PROVIDER !== "rules"
        ? {
            sharedProviderKey: `flowledger:ai:provider:concurrency:${config.OPERATIONS_AGENT_PROVIDER}`,
            sharedProviderLimit: config.AI_PROVIDER_SHARED_MAX_CONCURRENCY,
          }
        : {}),
    },
  );
  const operationsHandlers = new OperationsJobHandler({
    repository: operationsRepository,
    provider: operationsProvider,
    fallbackProvider: operationsFallbackProvider,
    registry: operationsToolRegistry,
    concurrencyLimiter: operationsConcurrencyLimiter,
    telemetry: operationsTelemetry,
    logger,
    ownershipLeaseMs: config.OPERATIONS_AGENT_OWNERSHIP_LEASE_MS,
  });

  createMetrics("worker", config.OBSERVABILITY_ENABLED);
  setServiceUp(true);
  const metricsServer: MetricsServerHandle | null = config.OBSERVABILITY_ENABLED
    ? startMetricsServer({
        host: config.METRICS_HOST,
        port: config.METRICS_PORT,
        logger,
      })
    : null;

  const refreshHealth = async (nextStatus: WorkerHealthSnapshot["status"], error?: string) => {
    status = nextStatus;
    const queueCounts = await getQueueCounts(opsQueue)
      .then((counts): WorkerHealthSnapshot["queue"] => ({
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
      }))
      .catch((): WorkerHealthSnapshot["queue"] => null);
    const snapshot: WorkerHealthSnapshot = {
      workerId,
      status,
      startedAt,
      updatedAt: new Date().toISOString(),
      pid: process.pid,
      lastSuccessfulSweepAt,
      queue: queueCounts,
      error,
    };
    if (queueCounts) {
      setQueueGauge(FLOWLEDGER_QUEUE_NAME, "waiting", queueCounts.waiting);
      setQueueGauge(FLOWLEDGER_QUEUE_NAME, "active", queueCounts.active);
      setQueueGauge(FLOWLEDGER_QUEUE_NAME, "failed", queueCounts.failed);
      setQueueGauge(FLOWLEDGER_QUEUE_NAME, "delayed", queueCounts.delayed);
    }
    setWorkerHeartbeatFresh(status === "ready" || status === "draining");
    setServiceUp(status === "ready" || status === "draining");
    await writeWorkerHealth(snapshot);
    await publishWorkerHealthToRedis(producerConnection, snapshot).catch(() => undefined);
  };

  const worker = new Worker(FLOWLEDGER_QUEUE_NAME, async (job: Job) => handlers.process(job), {
    connection: workerConnection,
    prefix: FLOWLEDGER_QUEUE_PREFIX,
    concurrency: config.JOB_WORKER_CONCURRENCY,
    lockDuration: config.JOB_LOCK_DURATION_MS,
    stalledInterval: config.JOB_STALLED_INTERVAL_MS,
  });

  const insightsShutdownController = new AbortController();
  const insightsWorker = new Worker(
    FLOWLEDGER_INSIGHTS_QUEUE_NAME,
    async (job: Job) => insightsHandlers.process(job, insightsShutdownController.signal),
    {
      connection: insightsWorkerConnection,
      prefix: FLOWLEDGER_QUEUE_PREFIX,
      concurrency: config.INSIGHTS_WORKER_CONCURRENCY,
      lockDuration: Math.max(
        config.JOB_LOCK_DURATION_MS,
        config.INSIGHTS_REQUEST_TIMEOUT_MS + 10_000,
      ),
      stalledInterval: config.JOB_STALLED_INTERVAL_MS,
    },
  );
  insightsWorker.on("failed", (job, error) => {
    logSanitizedError(logger, "Insights worker job failed", error, {
      jobId: String(job?.id ?? ""),
      jobName: job?.name ?? "unknown",
    });
  });
  insightsWorker.on("error", (error) => {
    logSanitizedError(logger, "Insights worker runtime error", error);
  });

  const operationsShutdownController = new AbortController();
  const operationsWorker = new Worker(
    FLOWLEDGER_OPERATIONS_QUEUE_NAME,
    async (job: Job) => operationsHandlers.process(job, operationsShutdownController.signal),
    {
      connection: operationsWorkerConnection,
      prefix: FLOWLEDGER_QUEUE_PREFIX,
      concurrency: config.OPERATIONS_AGENT_WORKER_CONCURRENCY,
      lockDuration: Math.max(
        config.JOB_LOCK_DURATION_MS,
        config.OPERATIONS_AGENT_TIMEOUT_MS + 15_000,
      ),
      stalledInterval: config.JOB_STALLED_INTERVAL_MS,
    },
  );
  operationsWorker.on("failed", (job, error) => {
    logSanitizedError(logger, "Operations worker job failed", error, {
      jobId: String(job?.id ?? ""),
      jobName: job?.name ?? "unknown",
    });
  });
  operationsWorker.on("error", (error) => {
    logSanitizedError(logger, "Operations worker runtime error", error);
  });

  worker.on("completed", (job) => {
    if (
      job.name === JOB_NAMES.paymentReconcileSweep ||
      job.name === JOB_NAMES.checkoutExpire ||
      job.name === JOB_NAMES.paymentFeeSync
    ) {
      lastSuccessfulSweepAt = new Date().toISOString();
    }
    void refreshHealth(status === "draining" ? "draining" : "ready");
  });
  worker.on("failed", (job, error) => {
    logSanitizedError(logger, "Worker job failed", error, {
      jobId: String(job?.id ?? ""),
      jobName: job?.name ?? "unknown",
    });
    void refreshHealth(status === "draining" ? "draining" : "ready");
  });
  worker.on("error", (error) => {
    logSanitizedError(logger, "Worker runtime error", error);
  });
  worker.on("stalled", (jobId) => {
    logger.warn({ jobId }, "Background job stalled and will be retried");
  });

  await refreshHealth("ready");
  const healthHeartbeat = setInterval(() => {
    if (status !== "ready" && status !== "draining") return;
    void refreshHealth(status);
  }, HEALTH_HEARTBEAT_INTERVAL_MS);
  healthHeartbeat.unref();

  const operationsRecoveryInterval = setInterval(() => {
    if (status !== "ready") return;
    void reconcileOperationsQueue(operationsRepository, operationsJobQueue, {
      ownershipLeaseMs: config.OPERATIONS_AGENT_OWNERSHIP_LEASE_MS,
      logger,
    }).catch(() => undefined);
  }, 15_000);
  operationsRecoveryInterval.unref();

  logger.info(
    {
      concurrency: config.JOB_WORKER_CONCURRENCY,
      queue: FLOWLEDGER_QUEUE_NAME,
      provider: defaultProvider.id,
      multiProviderReconciliationEnabled: multiProviderEnabled,
      reconcilableProviders: providerRegistry.reconcilableProviderIds(),
      attempts: config.JOB_ATTEMPTS ?? DEFAULT_JOB_ATTEMPTS,
      backoffMs: config.JOB_BACKOFF_MS ?? DEFAULT_JOB_BACKOFF_MS,
      removeOnComplete: config.JOB_REMOVE_ON_COMPLETE ?? DEFAULT_REMOVE_ON_COMPLETE,
      removeOnFail: config.JOB_REMOVE_ON_FAIL ?? DEFAULT_REMOVE_ON_FAIL,
    },
    "FlowLedger worker ready",
  );

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (reason = "shutdown"): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    logger.info({ reason }, "Shutting down worker runtime");
    shutdownPromise = (async () => {
      clearInterval(healthHeartbeat);
      clearInterval(operationsRecoveryInterval);
      await refreshHealth("draining");
      try {
        insightsShutdownController.abort();
        operationsShutdownController.abort();
        await bounded(
          (async () => {
            await Promise.all([worker.close(), insightsWorker.close(), operationsWorker.close()]);
            await jobQueue.close();
            await insightsJobQueue.close();
            await operationsJobQueue.close();
            await opsQueue.close();
            await producerConnection.quit();
            await workerConnection.quit();
            await insightsWorkerConnection.quit();
            await operationsWorkerConnection.quit();
            await database.close();
          })(),
          config.SHUTDOWN_TIMEOUT_MS,
        );
        await metricsServer?.close().catch(() => undefined);
        setServiceUp(false);
        setWorkerHeartbeatFresh(false);
        await refreshHealth("stopped");
      } catch (error) {
        logSanitizedError(logger, "Worker shutdown incomplete", error);
        await metricsServer?.close().catch(() => undefined);
        await refreshHealth("stopped", "shutdown_incomplete");
        throw error;
      }
    })();
    return shutdownPromise;
  };

  return {
    logger,
    worker,
    insightsWorker,
    operationsWorker,
    jobQueue,
    insightsJobQueue,
    operationsJobQueue,
    shutdown,
    refreshHealth,
  };
}

export type WorkerRuntime = Awaited<ReturnType<typeof createWorkerRuntime>>;
