import {
  cryptoNetworkInfoSchema,
  cryptoOverviewQuerySchema,
  cryptoOverviewResponseSchema,
  dashboardMetricsSchema,
  dashboardQuerySchema,
  paymentDetailsSchema,
  paymentEventSchema,
  paymentListQuerySchema,
  paymentListResponseSchema,
  type CryptoNetworkInfo,
} from "@flowledger/shared";
import type { Request, Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import {
  LOCAL_CRYPTO_CHAIN_ID,
  LOCAL_CRYPTO_NETWORK_NAME,
  LOCAL_CRYPTO_TOKEN_DECIMALS,
  LOCAL_CRYPTO_TOKEN_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "../payment-providers/crypto/constants.js";
import type {
  DateInterval,
  PaymentListRequest,
  PaymentRepository,
  PaymentResult,
} from "./types.js";

const idSchema = z.string().uuid();
const maximumRangeMs = 90 * 24 * 60 * 60 * 1_000;

function dayStart(value: string): Date {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, "Invalid date range");
  }
  return date;
}

function validateInterval(interval: DateInterval): DateInterval {
  const duration = interval.end.getTime() - interval.start.getTime();
  if (duration <= 0 || duration > maximumRangeMs) {
    throw new HttpError(400, "Invalid date range");
  }
  return interval;
}

function dashboardInterval(query: z.infer<typeof dashboardQuerySchema>, now: Date): DateInterval {
  if (query.start && query.end) {
    return validateInterval({ start: dayStart(query.start), end: dayStart(query.end) });
  }
  const days = query.preset === "7d" ? 7 : query.preset === "90d" ? 90 : 30;
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1_000);
  return { start, end };
}

function optionalInterval(start?: string, end?: string): DateInterval | undefined {
  if (!start || !end) return undefined;
  return validateInterval({ start: dayStart(start), end: dayStart(end) });
}

function userId(request: Request): string {
  const id = request.session.userId;
  if (!id) throw new HttpError(401, "Authentication required");
  return id;
}

function requireValue<T>(result: PaymentResult<T>, missingMessage = "Merchant not found"): T {
  if (result.access === "not_found") throw new HttpError(404, missingMessage);
  if (result.access === "suspended") throw new HttpError(403, "Merchant unavailable");
  return result.value;
}

const DEFAULT_CRYPTO_NETWORK_INFO: CryptoNetworkInfo = cryptoNetworkInfoSchema.parse({
  sandbox: true,
  networkName: LOCAL_CRYPTO_NETWORK_NAME,
  chainId: LOCAL_CRYPTO_CHAIN_ID.toString(),
  tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
  tokenName: LOCAL_CRYPTO_TOKEN_NAME,
  tokenDecimals: LOCAL_CRYPTO_TOKEN_DECIMALS,
  configured: false,
  activeCheckoutProvider: false,
  requiredConfirmations: 3,
  demoFundingEnabled: false,
  activeChainInstanceId: null,
  tokenAddress: null,
  disclosure:
    "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
});

export function configurePaymentRoutes(
  router: Router,
  repository: PaymentRepository,
  now: () => Date = () => new Date(),
  cryptoNetwork: CryptoNetworkInfo = DEFAULT_CRYPTO_NETWORK_INFO,
): void {
  router.get(
    "/api/v1/merchants/:merchantId/dashboard",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = dashboardQuerySchema.parse(request.query);
      const value = requireValue(
        await repository.dashboard(userId(request), merchantId, {
          interval: dashboardInterval(query, now()),
          currency: query.currency,
        }),
      );
      response.set("Cache-Control", "private, no-store").json(dashboardMetricsSchema.parse(value));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/payments",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = paymentListQuerySchema.parse(request.query);
      const { start, end, ...filters } = query;
      const listRequest: PaymentListRequest = {
        ...filters,
        interval: optionalInterval(start, end),
      };
      const value = requireValue(await repository.list(userId(request), merchantId, listRequest));
      response
        .set("Cache-Control", "private, no-store")
        .json(paymentListResponseSchema.parse(value));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/payments/:paymentId",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const paymentId = idSchema.parse(request.params.paymentId);
      const value = requireValue(await repository.detail(userId(request), merchantId, paymentId));
      if (!value) throw new HttpError(404, "Payment not found");
      response.set("Cache-Control", "private, no-store").json(paymentDetailsSchema.parse(value));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/payments/:paymentId/events",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const paymentId = idSchema.parse(request.params.paymentId);
      const value = requireValue(await repository.events(userId(request), merchantId, paymentId));
      if (!value) throw new HttpError(404, "Payment not found");
      response
        .set("Cache-Control", "private, no-store")
        .json(z.array(paymentEventSchema).parse(value));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/crypto/overview",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      if (!repository.cryptoOverview) {
        throw new HttpError(503, "Crypto overview unavailable");
      }
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = cryptoOverviewQuerySchema.parse(request.query);
      const value = requireValue(
        await repository.cryptoOverview(userId(request), merchantId, query, cryptoNetwork),
      );
      response
        .set("Cache-Control", "private, no-store")
        .json(cryptoOverviewResponseSchema.parse(value));
    }),
  );
}
