import { createHmac } from "node:crypto";
import { csrfSync } from "csrf-sync";
import session from "express-session";
import { createApp } from "./app.js";
import type { AppConfig } from "./config.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./logger.js";
import {
  createMetrics,
  setServiceUp,
  startMetricsServer,
  type MetricsServerHandle,
} from "./modules/observability/index.js";
import { configureAuthRoutes } from "./modules/auth/routes.js";
import { sessionCookieName, sessionCookieOptions } from "./modules/auth/cookies.js";
import { LoginRateLimiter, PasswordChangeRateLimiter } from "./modules/auth/rate-limit.js";
import { BoundedRedisSessionStore } from "./modules/auth/session-store.js";
import { DrizzleCustomerRepository } from "./modules/customers/repository.js";
import { configureCustomerRoutes } from "./modules/customers/routes.js";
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
import {
  ANVIL_DEV_PRIVATE_KEY,
  LOCAL_CRYPTO_CHAIN_ID,
  LOCAL_CRYPTO_NETWORK_NAME,
  LOCAL_CRYPTO_TOKEN_DECIMALS,
  LOCAL_CRYPTO_TOKEN_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "./modules/payment-providers/crypto/constants.js";
import { CryptoPaymentProvider } from "./modules/payment-providers/crypto/provider.js";
import { configureCryptoRoutes } from "./modules/payment-providers/crypto/routes.js";
import { CryptoDemoSubmitter } from "./modules/payment-providers/crypto/submit.js";
import { normalizeAddress, type CryptoRpcConfig } from "./modules/payment-providers/crypto/rpc.js";
import { LocalPaymentSimulator } from "./modules/payment-providers/simulator/provider.js";
import { StripeCheckoutProvider } from "./modules/payment-providers/stripe/provider.js";
import { configureStripeWebhookRoute } from "./modules/payment-providers/stripe/webhook-route.js";
import { ProviderReconciliationService } from "./modules/payment-providers/reconciliation-service.js";
import {
  ProviderRegistry,
  type RegisteredProviderEntry,
} from "./modules/payment-providers/registry.js";
import type { CheckoutProvider, PaymentProviderId } from "./modules/payment-providers/types.js";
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

function isAllowedCryptoRpcHost(urlValue: string): boolean {
  try {
    const host = new URL(urlValue).hostname;
    return (
      host === "anvil" || host === "localhost" || host === "127.0.0.1" || host.endsWith(".internal")
    );
  } catch {
    return false;
  }
}

export function createProviderRegistry(
  config: AppConfig,
  database: ReturnType<typeof createDatabase>["db"],
  coordination?: SimulatorCoordinationStore,
): {
  registry: ProviderRegistry;
  defaultProvider: CheckoutProvider;
  simulator: LocalPaymentSimulator;
  crypto?: CryptoPaymentProvider;
  stripe?: StripeCheckoutProvider;
} {
  const entries: RegisteredProviderEntry[] = [];
  const unavailableReasons: Partial<Record<PaymentProviderId, string>> = {};

  // Local simulator depends only on PostgreSQL and local webhook signing secret, so it is
  // always registered for historical reconciliation regardless of default PAYMENT_PROVIDER.
  const simulator = new LocalPaymentSimulator(database, {
    publicAppUrl: config.PUBLIC_APP_URL!,
    webhookSecret: simulatorWebhookSecret(config),
    webhookToleranceSeconds: config.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
    coordination,
  });
  entries.push({ provider: simulator });

  let stripe: StripeCheckoutProvider | undefined;
  if (
    config.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    config.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")
  ) {
    stripe = new StripeCheckoutProvider({
      secretKey: config.STRIPE_SECRET_KEY,
      webhookSecret: config.STRIPE_WEBHOOK_SECRET,
      publicAppUrl: config.PUBLIC_APP_URL!,
      timeoutMs: config.STRIPE_REQUEST_TIMEOUT_MS,
      maxNetworkRetries: config.STRIPE_NETWORK_RETRIES,
      webhookToleranceSeconds: config.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
      accountId: config.STRIPE_ACCOUNT_ID,
    });
    entries.push({ provider: stripe, accountScope: config.STRIPE_ACCOUNT_ID ?? null });
  } else {
    unavailableReasons.stripe_test = "stripe_credentials_unconfigured";
  }

  let crypto: CryptoPaymentProvider | undefined;
  if (
    config.CRYPTO_RPC_URL &&
    config.CRYPTO_TOKEN_ADDRESS &&
    config.CRYPTO_CHAIN_INSTANCE_ID &&
    config.CRYPTO_CHAIN_ID === 31337n &&
    isAllowedCryptoRpcHost(config.CRYPTO_RPC_URL)
  ) {
    const cryptoConfig = cryptoRpcConfigFromEnv(config);
    crypto = new CryptoPaymentProvider(database, cryptoConfig, config.PUBLIC_APP_URL!);
    entries.push({ provider: crypto, accountScope: cryptoConfig.chainInstanceId });
  } else if (!config.CRYPTO_RPC_URL) {
    unavailableReasons.local_crypto = "crypto_rpc_unconfigured";
  } else if (!config.CRYPTO_CHAIN_INSTANCE_ID) {
    unavailableReasons.local_crypto = "crypto_chain_identity_unconfigured";
  } else if (!config.CRYPTO_TOKEN_ADDRESS) {
    unavailableReasons.local_crypto = "crypto_token_unconfigured";
  } else {
    unavailableReasons.local_crypto = "crypto_configuration_invalid";
  }

  const defaultProviderId: PaymentProviderId =
    config.PAYMENT_PROVIDER === "stripe"
      ? "stripe_test"
      : config.PAYMENT_PROVIDER === "crypto"
        ? "local_crypto"
        : "local_simulator";

  const registry = new ProviderRegistry({
    defaultProviderId,
    providers: entries,
    unavailableReasons,
  });

  return {
    registry,
    defaultProvider: registry.getDefaultCheckoutProvider(),
    simulator,
    crypto,
    stripe,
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
  const { defaultProvider, simulator, crypto } = createProviderRegistry(
    config,
    database,
    coordination,
  );
  return {
    provider: defaultProvider,
    ...(defaultProvider.id === "local_simulator" ? { simulator } : {}),
    ...(defaultProvider.id === "local_crypto" && crypto ? { crypto } : {}),
  };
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
  const customerRepository = new DrizzleCustomerRepository(database.db);
  const simulatorCoordination = createSimulatorCoordination(redis.client);
  const {
    registry: providerRegistry,
    defaultProvider: checkoutProvider,
    simulator,
    crypto,
    stripe,
  } = createProviderRegistry(config, database.db, simulatorCoordination);
  const paymentLinkRepository = new DrizzlePaymentLinkRepository(database.db, checkoutProvider);
  const webhookService = new ProviderWebhookService(database.db, providerRegistry);
  const reconciliationService = new ProviderReconciliationService(
    database.db,
    providerRegistry,
    webhookService,
  );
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
  const passwordChangeRateLimiter = new PasswordChangeRateLimiter(
    redis.client,
    config.SESSION_SECRET,
    config.LOGIN_RATE_LIMIT_WINDOW_MS,
    Math.min(config.LOGIN_RATE_LIMIT_MAX, 5),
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
      if (stripe) {
        configureStripeWebhookRoute(router, stripe, {
          process: (event) => webhookService.processForProvider("stripe_test", event),
        });
      }
      if (checkoutProvider.id === "local_simulator") {
        configureSimulatorRoutes(router, {
          simulator,
          webhookService: {
            process: (event) => webhookService.processForProvider("local_simulator", event),
          },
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
        passwordChangeRateLimiter,
        revokeUserSessions: (userId) => sessionStore.revokeUserSessions(userId),
        csrf,
        allowedOrigins,
        secureCookies: config.NODE_ENV === "production",
      });
      configureMerchantRoutes(router, merchantRepository, {
        csrf,
        allowedOrigins,
        paymentConfig: {
          providerRegistry,
          cryptoRequiredConfirmations: config.CRYPTO_REQUIRED_CONFIRMATIONS,
          cryptoDemoFundingEnabled: config.CRYPTO_DEMO_FUNDING_ENABLED,
        },
      });
      configurePaymentRoutes(router, paymentRepository, () => new Date(), {
        sandbox: true,
        networkName: LOCAL_CRYPTO_NETWORK_NAME,
        chainId: LOCAL_CRYPTO_CHAIN_ID.toString(),
        tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
        tokenName: LOCAL_CRYPTO_TOKEN_NAME,
        tokenDecimals: LOCAL_CRYPTO_TOKEN_DECIMALS,
        configured: Boolean(crypto),
        activeCheckoutProvider: checkoutProvider.id === "local_crypto",
        requiredConfirmations: config.CRYPTO_REQUIRED_CONFIRMATIONS,
        demoFundingEnabled: config.CRYPTO_DEMO_FUNDING_ENABLED,
        activeChainInstanceId: crypto ? (config.CRYPTO_CHAIN_INSTANCE_ID ?? null) : null,
        tokenAddress:
          crypto && config.CRYPTO_TOKEN_ADDRESS
            ? normalizeAddress(config.CRYPTO_TOKEN_ADDRESS)
            : null,
        disclosure:
          "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
      });
      configureCustomerRoutes(router, customerRepository);
      configurePaymentLinkRoutes(router, {
        repository: paymentLinkRepository,
        rateLimiter: checkoutRateLimiter,
        csrf,
        allowedOrigins,
        reconciliation: reconciliationService,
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
          reconciliation: reconciliationService,
          submitter: new CryptoDemoSubmitter(database.db, cryptoRpcConfigFromEnv(config)),
          config: cryptoRpcConfigFromEnv(config),
          checkoutRateLimiter,
          allowedOrigins,
        });
      }
    },
  });

  createMetrics("api", config.OBSERVABILITY_ENABLED);
  setServiceUp(true);
  let metricsServer: MetricsServerHandle | null = null;
  if (config.OBSERVABILITY_ENABLED) {
    metricsServer = startMetricsServer({
      host: config.METRICS_HOST,
      port: config.METRICS_PORT,
      logger,
    });
  }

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

  const runtime = createRuntime({
    app,
    port: config.API_PORT,
    shutdownTimeoutMs: config.SHUTDOWN_TIMEOUT_MS,
    logger,
    database,
    redis: managedRedis,
  });

  return {
    logger,
    runtime: {
      server: runtime.server,
      start: () => runtime.start(),
      shutdown: async (signal?: string) => {
        setServiceUp(false);
        await metricsServer?.close().catch(() => undefined);
        await runtime.shutdown(signal);
      },
    },
  };
}
