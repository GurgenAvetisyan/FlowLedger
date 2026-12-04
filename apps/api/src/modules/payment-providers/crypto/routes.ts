import { checkoutPublicStatusSchema, paymentLinkAmountSchema } from "@flowledger/shared";
import type { Express, NextFunction, Request, Response } from "express";
import { and, asc, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../../db/client.js";
import {
  checkoutSessions,
  cryptoPaymentIntents,
  cryptoSubmissionIntents,
  cryptoTransferEvidence,
  merchants,
  paymentLinks,
  paymentProviderSessions,
  payments,
} from "../../../db/schema.js";
import { HttpError } from "../../../middleware/errors.js";
import type { CheckoutRateLimiter } from "../../payment-links/rate-limit.js";
import type { ProviderReconciliationService } from "../reconciliation-service.js";
import {
  LOCAL_CRYPTO_NETWORK_NAME,
  LOCAL_CRYPTO_TOKEN_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "./constants.js";
import { formatTokenAtomic } from "./money.js";
import type { CryptoRpcConfig } from "./rpc.js";
import type { CryptoDemoSubmitter } from "./submit.js";

type Db = Database["db"];

const sendSchema = z
  .object({
    checkoutToken: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  })
  .strict();

function clientIp(request: Request): string {
  return request.ip ?? "unknown";
}

export function configureCryptoRoutes(
  app: Express,
  dependencies: {
    database: Db;
    reconciliation: ProviderReconciliationService;
    submitter: CryptoDemoSubmitter;
    config: CryptoRpcConfig;
    checkoutRateLimiter: CheckoutRateLimiter;
    allowedOrigins: ReadonlySet<string>;
  },
): void {
  const requireTrustedOrigin = (request: Request, response: Response, next: NextFunction) => {
    const origin = request.get("origin");
    if (origin && !dependencies.allowedOrigins.has(origin)) {
      response.status(403).json({ error: "Origin not allowed" });
      return;
    }
    next();
  };

  // Strictly observational read endpoint: never triggers provider RPC or mutates
  // payment state on GET. Automatic background reconciliation and explicit
  // POST .../refresh drive authoritative state transitions.
  app.get(
    "/api/v1/public/crypto/checkout/:sessionId",
    requireTrustedOrigin,
    async (request, response, next) => {
      try {
        const sessionId = String(request.params.sessionId ?? "");
        await dependencies.checkoutRateLimiter.consume("crypto", clientIp(request), sessionId);
        const [row] = await dependencies.database
          .select({
            intent: cryptoPaymentIntents,
            checkout: checkoutSessions,
            payment: payments,
            link: paymentLinks,
            merchant: merchants,
          })
          .from(cryptoPaymentIntents)
          .innerJoin(
            checkoutSessions,
            eq(checkoutSessions.id, cryptoPaymentIntents.checkoutSessionId),
          )
          .innerJoin(payments, eq(payments.id, cryptoPaymentIntents.paymentId))
          .innerJoin(paymentLinks, eq(paymentLinks.id, checkoutSessions.paymentLinkId))
          .innerJoin(merchants, eq(merchants.id, cryptoPaymentIntents.merchantId))
          .where(eq(cryptoPaymentIntents.providerSessionId, sessionId))
          .limit(1);
        if (!row) {
          response.status(404).json({ error: "Not found" });
          return;
        }

        const evidence = await dependencies.database
          .select()
          .from(cryptoTransferEvidence)
          .where(eq(cryptoTransferEvidence.intentId, row.intent.id))
          .orderBy(asc(cryptoTransferEvidence.observedAt));

        const [activeSubmission] = await dependencies.database
          .select({
            state: cryptoSubmissionIntents.state,
            txHash: cryptoSubmissionIntents.txHash,
          })
          .from(cryptoSubmissionIntents)
          .where(
            and(
              eq(cryptoSubmissionIntents.paymentIntentId, row.intent.id),
              ne(cryptoSubmissionIntents.state, "failed"),
            ),
          )
          .orderBy(desc(cryptoSubmissionIntents.createdAt), desc(cryptoSubmissionIntents.id))
          .limit(1);

        const matching = evidence.find((entry) => entry.matchedExpectedAmount);
        const fundingSubmitted =
          Boolean(activeSubmission) ||
          Boolean(
            matching &&
              matching.confirmationState !== "mismatched" &&
              matching.confirmationState !== "orphaned",
          );
        response.set("Cache-Control", "private, no-store").json({
          providerSessionId: row.intent.providerSessionId,
          checkoutToken: row.checkout.publicToken,
          merchantName: row.merchant.name,
          title: row.link.title,
          description: row.link.description,
          amountUsdMinor: paymentLinkAmountSchema.parse(row.intent.amountUsdMinor.toString()),
          amountTokenAtomic: row.intent.amountTokenAtomic.toString(),
          amountTokenDisplay: formatTokenAtomic(row.intent.amountTokenAtomic),
          currency: "USD",
          tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
          tokenName: LOCAL_CRYPTO_TOKEN_NAME,
          tokenDecimals: 6,
          tokenAddress: row.intent.tokenAddress,
          receivingAddress: row.intent.receivingAddress,
          networkName: LOCAL_CRYPTO_NETWORK_NAME,
          chainId: row.intent.chainId.toString(),
          chainInstanceId: row.intent.chainInstanceId,
          requiredConfirmations: row.intent.requiredConfirmations,
          confirmationsObserved: matching?.confirmationsObserved ?? 0,
          confirmationState: matching?.confirmationState ?? null,
          txHash: matching?.txHash ?? activeSubmission?.txHash ?? null,
          fundingSubmitted,
          paymentStatus: row.payment.status,
          expiresAt: row.intent.expiresAt.toISOString(),
          demoFundingEnabled: dependencies.config.demoFundingEnabled,
          disclosure:
            "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.",
        });
      } catch (error) {
        next(error);
      }
    },
  );

  app.post(
    "/api/v1/public/crypto/checkout/:sessionId/send-test-tokens",
    requireTrustedOrigin,
    async (request, response, next) => {
      try {
        const sessionId = String(request.params.sessionId ?? "");
        await dependencies.checkoutRateLimiter.consume("crypto", clientIp(request), sessionId);
        const body = sendSchema.parse(request.body);
        const idempotencyKey = String(request.get("idempotency-key") ?? "").trim();
        if (!/^[A-Za-z0-9._~-]{16,128}$/.test(idempotencyKey)) {
          throw new HttpError(400, "Idempotency-Key header is required");
        }
        const result = await dependencies.submitter.sendTestTokens({
          providerSessionId: sessionId,
          checkoutToken: body.checkoutToken,
          idempotencyKey,
        });
        if (result.outcome === "rejected") {
          response.set("Cache-Control", "private, no-store").status(409).json({
            error: result.reason,
          });
          return;
        }
        response.set("Cache-Control", "private, no-store").status(202).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  // Explicit state-changing reconciliation endpoint. Concurrent calls for the same
  // session coalesce inside ProviderReconciliationService and serialize writes in Postgres.
  app.post(
    "/api/v1/public/crypto/checkout/:sessionId/refresh",
    requireTrustedOrigin,
    async (request, response, next) => {
      try {
        const sessionId = String(request.params.sessionId ?? "");
        await dependencies.checkoutRateLimiter.consume("crypto", clientIp(request), sessionId);
        const [intent] = await dependencies.database
          .select({ checkoutSessionId: cryptoPaymentIntents.checkoutSessionId })
          .from(cryptoPaymentIntents)
          .where(eq(cryptoPaymentIntents.providerSessionId, sessionId))
          .limit(1);
        if (!intent) {
          response.status(404).json({ error: "Not found" });
          return;
        }
        await dependencies.reconciliation.reconcileDetailed(intent.checkoutSessionId);
        const [payment] = await dependencies.database
          .select({
            status: payments.status,
            amountMinor: payments.amountMinor,
            title: paymentLinks.title,
            merchantName: merchants.name,
            expiresAt: checkoutSessions.expiresAt,
            providerStatus: paymentProviderSessions.status,
          })
          .from(cryptoPaymentIntents)
          .innerJoin(payments, eq(payments.id, cryptoPaymentIntents.paymentId))
          .innerJoin(
            checkoutSessions,
            eq(checkoutSessions.id, cryptoPaymentIntents.checkoutSessionId),
          )
          .leftJoin(
            paymentProviderSessions,
            eq(paymentProviderSessions.checkoutSessionId, checkoutSessions.id),
          )
          .innerJoin(paymentLinks, eq(paymentLinks.id, checkoutSessions.paymentLinkId))
          .innerJoin(merchants, eq(merchants.id, cryptoPaymentIntents.merchantId))
          .where(eq(cryptoPaymentIntents.providerSessionId, sessionId))
          .limit(1);
        if (!payment) {
          response.status(404).json({ error: "Not found" });
          return;
        }
        response.set("Cache-Control", "private, no-store").json(
          checkoutPublicStatusSchema.parse({
            status: payment.status,
            amountMinor: payment.amountMinor.toString(),
            currency: "USD",
            paymentTitle: payment.title,
            merchantName: payment.merchantName,
            expiresAt: payment.expiresAt.toISOString(),
            providerStatus:
              payment.providerStatus === "expired"
                ? "failed"
                : (payment.providerStatus ?? "not_applicable"),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );
}
