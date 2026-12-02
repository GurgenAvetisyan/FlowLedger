import { createHmac } from "node:crypto";
import { csrfSync } from "csrf-sync";
import session from "express-session";
import { createApp } from "./app.js";
import type { AppConfig } from "./config.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./logger.js";
import { configureAuthRoutes } from "./modules/auth/routes.js";
import { sessionCookieName, sessionCookieOptions } from "./modules/auth/cookies.js";
import { LoginRateLimiter } from "./modules/auth/rate-limit.js";
import { BoundedRedisSessionStore } from "./modules/auth/session-store.js";
import { configureMerchantRoutes } from "./modules/merchants/routes.js";
import { DrizzleMerchantRepository } from "./modules/merchants/repository.js";
import { CheckoutRateLimiter } from "./modules/payment-links/rate-limit.js";
import { DrizzlePaymentLinkRepository } from "./modules/payment-links/repository.js";
import { configurePaymentLinkRoutes } from "./modules/payment-links/routes.js";
import { configureSimulatorRoutes } from "./modules/payment-providers/simulator/routes.js";
import {
  createNodeRedisKeyValueStore,
  SimulatorCoordinationStore,
} from "./modules/payment-providers/simulator/coordination.js";
import { ANVIL_DEV_PRIVATE_KEY } from "./modules/payment-providers/crypto/constants.js";
import { CryptoPaymentProvider } from "./modules/payment-providers/crypto/provider.js";
import { configureCryptoRoutes } from "./modules/payment-providers/crypto/routes.js";
import { CryptoDemoSubmitter } from "./modules/payment-providers/crypto/submit.js";
import { normalizeAddress, type CryptoRpcConfig } from "./modules/payment-providers/crypto/rpc.js";
import { LocalPaymentSimulator } from "./modules/payment-providers/simulator/provider.js";
import { StripeCheckoutProvider } from "./modules/payment-providers/stripe/provider.js";
import { configureStripeWebhookRoute } from "./modules/payment-providers/stripe/webhook-route.js";
import type { CheckoutProvider } from "./modules/payment-providers/types.js";
import { ProviderWebhookService } from "./modules/payment-providers/webhook-service.js";
import { DrizzlePaymentRepository } from "./modules/payments/repository.js";
import { configurePaymentRoutes } from "./modules/payments/routes.js";
import { InsightsRedisCache } from "./modules/insights/cache.js";
import { InsightsJobQueue } from "./modules/insights/jobs.js";
import { createInsightsProviderBundle } from "./modules/insights/providers/factory.js";
import { InsightsRateLimiter } from "./modules/insights/rate-limit.js";
import { DrizzleInsightsRepository } from "./modules/insights/repository.js";
import { configureInsightsRoutes } from "./modules/insights/routes.js";
import { InsightsService } from "./modules/insights/service.js";
import { InsightsTelemetry } from "./modules/insights/telemetry.js";
import { createBullMqConnection } from "./modules/jobs/connection.js";
import { OperationsJobQueue } from "./modules/operations-agent/jobs.js";
import { createOperationsProviderBundle } from "./modules/operations-agent/providers/factory.js";
import { OperationsRateLimiter } from "./modules/operations-agent/rate-limit.js";
import { DrizzleOperationsRepository } from "./modules/operations-agent/repository.js";
import { configureOperationsRoutes } from "./modules/operations-agent/routes.js";
import { OperationsService } from "./modules/operations-agent/service.js";
import { OperationsTelemetry } from "./modules/operations-agent/telemetry.js";
import {
  createOperationsToolRegistry,
  RecentErrorRing,
} from "./modules/operations-agent/tools/collectors.js";
import { DrizzleAuthRepository } from "./modules/users/repository.js";
import { createRedis, type RedisClientLike } from "./redis/client.js";
import { createRuntime } from "./runtime.js";

function simulatorWebhookSecret(config: AppConfig): string {
  return (
    config.SIMULATOR_WEBHOOK_SECRET ??
    createHmac("sha256", config.SESSION_SECRET).update("flowledger-simulator").digest("hex")
  );
}

export function cryptoRpcConfigFromEnv(config: AppConfig): CryptoRpcConfig {
  return {
    rpcUrl: config.CRYPTO_RPC_URL!,
    chainId: config.CRYPTO_CHAIN_ID,
    requestTimeoutMs: config.CRYPTO_RPC_TIMEOUT_MS,
    tokenAddress: normalizeAddress(config.CRYPTO_TOKEN_ADDRESS!),
    chainInstanceId: config.CRYPTO_CHAIN_INSTANCE_ID!,
    requiredConfirmations: config.CRYPTO_REQUIRED_CONFIRMATIONS,
    demoFundingEnabled: config.CRYPTO_DEMO_FUNDING_ENABLED,
    demoPrivateKey: config.CRYPTO_DEMO_PRIVATE_KEY ?? ANVIL_DEV_PRIVATE_KEY,
  };
}

export function createCheckoutProvider(
  config: AppConfig,
  database: ReturnType<typeof createDatabase>["db"],
  coordination?: SimulatorCoordinationStore,
): {
  provider: CheckoutProvider;
  simulator?: LocalPaymentSimulator;
  crypto?: CryptoPaymentProvider;
} {
  if (config.PAYMENT_PROVIDER === "stripe") {
    return {
      provider: new StripeCheckoutProvider({
        secretKey: config.STRIPE_SECRET_KEY!,
        webhookSecret: config.STRIPE_WEBHOOK_SECRET!,
        publicAppUrl: config.PUBLIC_APP_URL!,
        timeoutMs: config.STRIPE_REQUEST_TIMEOUT_MS,
        maxNetworkRetries: config.STRIPE_NETWORK_RETRIES,
        webhookToleranceSeconds: config.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
        accountId: config.STRIPE_ACCOUNT_ID,
      }),
    };
  }
  if (config.PAYMENT_PROVIDER === "crypto") {
    const cryptoConfig = cryptoRpcConfigFromEnv(config);
    const crypto = new CryptoPaymentProvider(database, cryptoConfig, config.PUBLIC_APP_URL!);
    return { provider: crypto, crypto };
  }
  const simulator = new LocalPaymentSimulator(database, {
    publicAppUrl: config.PUBLIC_APP_URL!,
    webhookSecret: simulatorWebhookSecret(config),
    webhookToleranceSeconds: config.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
    coordination,
  });
  return { provider: simulator, simulator };
}

export function createSimulatorCoordination(
  redisClient: RedisClientLike,
): SimulatorCoordinationStore {
  return new SimulatorCoordinationStore(createNodeRedisKeyValueStore(redisClient));
}

export function createProductionRuntime(config: AppConfig) {
  const logger = createLogger(config.LOG_LEVEL);
  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  const redis = createRedis(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    pingTimeoutMs: config.REDIS_PING_TIMEOUT_MS,
    reconnectMaxAttempts: config.REDIS_RECONNECT_MAX_ATTEMPTS,
    reconnectBaseDelayMs: config.REDIS_RECONNECT_BASE_DELAY_MS,
    reconnectMaxDelayMs: config.REDIS_RECONNECT_MAX_DELAY_MS,
    logger,
  });
  const authRepository = new DrizzleAuthRepository(database.db);
  const merchantRepository = new DrizzleMerchantRepository(database.db);
  const paymentRepository = new DrizzlePaymentRepository(database.db);
  const simulatorCoordination = createSimulatorCoordination(redis.client);
  const {
    provider: checkoutProvider,
    simulator,
    crypto,
  } = createCheckoutProvider(config, database.db, simulatorCoordination);
  const paymentLinkRepository = new DrizzlePaymentLinkRepository(database.db, checkoutProvider);
  const webhookService = new ProviderWebhookService(database.db, checkoutProvider);
  const sessionStore = new BoundedRedisSessionStore(
    redis.client,
    "flowledger:session:",
    config.SESSION_TTL_MS,
    config.REDIS_OPERATION_TIMEOUT_MS,
  );
  const csrf = csrfSync();
  const rateLimiter = new LoginRateLimiter(
    redis.client,
    config.SESSION_SECRET,
    config.LOGIN_RATE_LIMIT_WINDOW_MS,
    config.LOGIN_RATE_LIMIT_MAX,
    config.REDIS_OPERATION_TIMEOUT_MS,
  );
  const allowedOrigins = new Set(config.CORS_ORIGINS);
  const checkoutRateLimiter = new CheckoutRateLimiter(
    redis.client,
    config.SESSION_SECRET,
    config.CHECKOUT_RATE_LIMIT_WINDOW_MS,
    config.CHECKOUT_RATE_LIMIT_MAX,
    config.REDIS_OPERATION_TIMEOUT_MS,
  );
  const insightsBullConnection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  insightsBullConnection.on("error", (error: unknown) => {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "UnknownError" },
      "Insights queue Redis connection event",
    );
  });
  const insightsJobQueue = new InsightsJobQueue({
    connection: insightsBullConnection,
    logger,
    producerTimeoutMs: config.JOB_PRODUCER_TIMEOUT_MS,
    removeOnComplete: config.JOB_REMOVE_ON_COMPLETE,
    removeOnFail: config.JOB_REMOVE_ON_FAIL,
  });
  const insightsRepository = new DrizzleInsightsRepository(database.db);
  const insightsCache = new InsightsRedisCache(
    redis.client,
    config.INSIGHTS_CACHE_TTL_SECONDS,
    config.REDIS_OPERATION_TIMEOUT_MS,
    Math.min(config.INSIGHTS_REQUEST_TIMEOUT_MS + 5_000, 125_000),
  );
  const insightsRateLimiter = new InsightsRateLimiter(redis.client, config.SESSION_SECRET, {
    userWindowMs: config.INSIGHTS_USER_RATE_LIMIT_WINDOW_MS,
    userMax: config.INSIGHTS_USER_RATE_LIMIT_MAX,
    merchantWindowMs: config.INSIGHTS_MERCHANT_RATE_LIMIT_WINDOW_MS,
    merchantMax: config.INSIGHTS_MERCHANT_RATE_LIMIT_MAX,
    timeoutMs: config.REDIS_OPERATION_TIMEOUT_MS,
  });
  const insightsTelemetry = new InsightsTelemetry(config.INSIGHTS_PROVIDER);
  const { configuredProvider: insightsProvider, rulesProvider: insightsRulesProvider } =
    createInsightsProviderBundle(config, {
      redis: redis.client,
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
  const operationsBullConnection = createBullMqConnection(config.REDIS_URL, {
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  operationsBullConnection.on("error", (error: unknown) => {
    logger.warn(
      { errorType: error instanceof Error ? error.name : "UnknownError" },
      "Operations queue Redis connection event",
    );
  });
  const operationsJobQueue = new OperationsJobQueue({
    connection: operationsBullConnection,
    logger,
    producerTimeoutMs: config.JOB_PRODUCER_TIMEOUT_MS,
    removeOnComplete: config.JOB_REMOVE_ON_COMPLETE,
    removeOnFail: config.JOB_REMOVE_ON_FAIL,
  });
  const operationsRepository = new DrizzleOperationsRepository(database.db);
  const operationsTelemetry = new OperationsTelemetry();
  const recentErrorRing = new RecentErrorRing(100);
  const { configuredProvider: operationsProvider } = createOperationsProviderBundle(config);
  const operationsToolRegistry = createOperationsToolRegistry({
    config,
    database,
    redis: operationsBullConnection,
    queueConnection: operationsBullConnection,
    recentErrorRing,
    appVersion: "0.1.0",
    processStartedAt: new Date(),
  });
  const operationsRateLimiter = new OperationsRateLimiter(
    operationsBullConnection,
    config.SESSION_SECRET,
    config.OPERATIONS_AGENT_RATE_LIMIT_WINDOW_MS,
    config.OPERATIONS_AGENT_RATE_LIMIT_MAX,
    config.REDIS_OPERATION_TIMEOUT_MS,
  );
  const operationsService = new OperationsService({
    config,
    repository: operationsRepository,
    provider: operationsProvider,
    registry: operationsToolRegistry,
    jobQueue: operationsJobQueue,
    queueConnection: operationsBullConnection,
    telemetry: operationsTelemetry,
    logger,
  });
  const app = createApp({
    readiness: { postgres: database.check, redis: redis.check },
    logger,
    corsOrigins: config.CORS_ORIGINS,
    trustProxy: config.TRUST_PROXY,
    readinessTimeoutMs: config.READINESS_TIMEOUT_MS,
    configureRawRoutes: (router) => {
      if (checkoutProvider.id === "stripe_test") {
        configureStripeWebhookRoute(router, checkoutProvider, webhookService);
        return;
      }
      if (simulator) {
        configureSimulatorRoutes(router, {
          simulator,
          webhookService,
          database: database.db,
          rateLimiter: checkoutRateLimiter,
          allowedOrigins,
        });
      }
    },
    configureRoutes: (router) => {
      router.use(
        session({
          name: sessionCookieName,
          secret: config.SESSION_SECRET,
          store: sessionStore,
          resave: false,
          saveUninitialized: false,
          rolling: true,
          cookie: sessionCookieOptions(config.NODE_ENV === "production", config.SESSION_TTL_MS),
        }),
      );
      configureAuthRoutes(router, {
        repository: authRepository,
        rateLimiter,
        csrf,
        allowedOrigins,
        secureCookies: config.NODE_ENV === "production",
      });
      configureMerchantRoutes(router, merchantRepository);
      configurePaymentRoutes(router, paymentRepository);
      configurePaymentLinkRoutes(router, {
        repository: paymentLinkRepository,
        rateLimiter: checkoutRateLimiter,
        csrf,
        allowedOrigins,
      });
      configureInsightsRoutes(router, {
        service: insightsService,
        rateLimiter: insightsRateLimiter,
        telemetry: insightsTelemetry,
        csrf,
        allowedOrigins,
      });
      configureOperationsRoutes(router, {
        service: operationsService,
        repository: operationsRepository,
        rateLimiter: operationsRateLimiter,
        csrf,
        allowedOrigins,
      });
      if (crypto) {
        configureCryptoRoutes(router, {
          database: database.db,
          provider: crypto,
          submitter: new CryptoDemoSubmitter(database.db, cryptoRpcConfigFromEnv(config)),
          config: cryptoRpcConfigFromEnv(config),
          checkoutRateLimiter,
          allowedOrigins,
        });
      }
    },
  });

  const managedRedis = {
    connect: () => redis.connect(),
    close: async () => {
      await operationsJobQueue.close().catch(() => undefined);
      if (operationsBullConnection.status !== "end") {
        await operationsBullConnection.quit().catch(() => {
          operationsBullConnection.disconnect();
        });
      }
      await insightsJobQueue.close().catch(() => undefined);
      if (insightsBullConnection.status !== "end") {
        await insightsBullConnection.quit().catch(() => {
          insightsBullConnection.disconnect();
        });
      }
      await redis.close();
    },
  };

  return {
    logger,
    runtime: createRuntime({
      app,
      port: config.API_PORT,
      shutdownTimeoutMs: config.SHUTDOWN_TIMEOUT_MS,
      logger,
      database,
      redis: managedRedis,
    }),
  };
}
