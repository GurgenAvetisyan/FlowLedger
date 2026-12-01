import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Wallet } from "ethers";
import type { Database } from "../../../db/client.js";
import {
  cryptoChainDeployments,
  cryptoPaymentIntents,
  cryptoTransferEvidence,
} from "../../../db/schema.js";
import {
  AmbiguousProviderError,
  DefiniteProviderError,
  type CheckoutProvider,
  type ProviderCheckoutRequest,
  type ProviderCheckoutSession,
  type VerifiedProviderEvent,
} from "../types.js";
import {
  LOCAL_CRYPTO_CHAIN_ID,
  LOCAL_CRYPTO_PROVIDER_ID,
  LOCAL_CRYPTO_SESSION_PREFIX,
} from "./constants.js";
import { usdMinorToTokenAtomic } from "./money.js";
import {
  assertLocalChain,
  assertTrustedDeployment,
  createCryptoProvider,
  normalizeAddress,
  type CryptoRpcConfig,
  withTimeout,
} from "./rpc.js";
import { verifyQualifyingTransfer } from "./verification.js";

type Db = Database["db"];

function sessionId(): string {
  return `${LOCAL_CRYPTO_SESSION_PREFIX}${randomBytes(16).toString("hex")}`;
}

export class CryptoPaymentProvider implements CheckoutProvider {
  readonly id = LOCAL_CRYPTO_PROVIDER_ID;

  constructor(
    private readonly database: Db,
    private readonly config: CryptoRpcConfig,
    private readonly publicAppUrl: string,
  ) {}

  async createCheckout(
    request: ProviderCheckoutRequest,
    idempotencyKey: string,
  ): Promise<ProviderCheckoutSession> {
    void idempotencyKey;
    const rpc = createCryptoProvider(this.config);
    try {
      await assertLocalChain(rpc, this.config.chainId);
    } catch (error) {
      throw new AmbiguousProviderError(
        error instanceof Error ? error.message : "Local blockchain unavailable",
      );
    }
    try {
      await assertTrustedDeployment(rpc, this.config.tokenAddress, this.config.chainInstanceId);
    } catch (error) {
      throw new DefiniteProviderError(
        error instanceof Error ? error.message : "Local crypto deployment identity mismatch",
      );
    }

    const [deployment] = await this.database
      .select()
      .from(cryptoChainDeployments)
      .where(
        and(
          eq(cryptoChainDeployments.chainInstanceId, this.config.chainInstanceId),
          eq(cryptoChainDeployments.tokenAddress, normalizeAddress(this.config.tokenAddress)),
        ),
      )
      .limit(1);
    if (!deployment) {
      throw new DefiniteProviderError("Local crypto token deployment is not registered");
    }
    if (deployment.chainId !== LOCAL_CRYPTO_CHAIN_ID) {
      throw new DefiniteProviderError("Registered crypto deployment is not local");
    }

    const existing = await this.database
      .select()
      .from(cryptoPaymentIntents)
      .where(eq(cryptoPaymentIntents.checkoutSessionId, request.checkoutSessionId))
      .limit(1);
    if (existing[0]) {
      return this.toSession(existing[0], "open", "unpaid", null);
    }

    const providerSessionId = sessionId();
    const receivingAddress = Wallet.createRandom().address;
    const amountTokenAtomic = usdMinorToTokenAtomic(request.amountMinor);
    const now = new Date();

    const [intent] = await this.database
      .insert(cryptoPaymentIntents)
      .values({
        providerSessionId,
        checkoutSessionId: request.checkoutSessionId,
        paymentId: request.paymentId,
        merchantId: request.merchantId,
        chainDeploymentId: deployment.id,
        chainId: deployment.chainId,
        chainInstanceId: deployment.chainInstanceId,
        tokenAddress: deployment.tokenAddress,
        receivingAddress,
        amountUsdMinor: request.amountMinor,
        amountTokenAtomic,
        requiredConfirmations: this.config.requiredConfirmations,
        expiresAt: request.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!intent) throw new AmbiguousProviderError("Crypto payment intent persistence failed");

    return this.toSession(intent, "open", "unpaid", null);
  }

  async retrieveCheckout(sessionIdValue: string): Promise<ProviderCheckoutSession> {
    if (!sessionIdValue.startsWith(LOCAL_CRYPTO_SESSION_PREFIX)) {
      throw new DefiniteProviderError("Unknown crypto checkout session");
    }
    const [intent] = await this.database
      .select()
      .from(cryptoPaymentIntents)
      .where(eq(cryptoPaymentIntents.providerSessionId, sessionIdValue))
      .limit(1);
    if (!intent) throw new DefiniteProviderError("Crypto checkout session not found");
    if (intent.chainInstanceId !== this.config.chainInstanceId) {
      throw new DefiniteProviderError("Crypto checkout belongs to an incompatible chain instance");
    }
    if (normalizeAddress(intent.tokenAddress) !== normalizeAddress(this.config.tokenAddress)) {
      throw new DefiniteProviderError("Crypto checkout token does not match trusted deployment");
    }
    if (intent.chainId !== this.config.chainId) {
      throw new DefiniteProviderError("Crypto checkout chain ID does not match configuration");
    }

    const rpc = createCryptoProvider(this.config);
    await assertLocalChain(rpc, this.config.chainId);
    try {
      await assertTrustedDeployment(rpc, this.config.tokenAddress, this.config.chainInstanceId);
    } catch (error) {
      throw new DefiniteProviderError(
        error instanceof Error ? error.message : "Local crypto deployment identity mismatch",
      );
    }

    const now = new Date();

    // Invalidate previously confirmed evidence when its block is no longer canonical.
    // Historical payment rows are not auto-reversed; investigation markers drive manual review.
    const previouslyConfirmed = await this.database
      .select()
      .from(cryptoTransferEvidence)
      .where(
        and(
          eq(cryptoTransferEvidence.intentId, intent.id),
          eq(cryptoTransferEvidence.confirmationState, "confirmed"),
        ),
      );
    let postConfirmationInvalidation = false;
    for (const stored of previouslyConfirmed) {
      const block = await withTimeout(
        rpc.getBlock(Number(stored.blockNumber)),
        5_000,
        "reorgBlock",
      ).catch(() => null);
      if (!block || block.hash !== stored.blockHash) {
        postConfirmationInvalidation = true;
        await this.database
          .update(cryptoTransferEvidence)
          .set({
            confirmationState: "investigation_required",
            invalidatedAt: now,
            diagnosticCode: "post_confirmation_reorg",
            updatedAt: now,
          })
          .where(eq(cryptoTransferEvidence.id, stored.id));
      }
    }

    const { qualifying, mismatches } = await verifyQualifyingTransfer(rpc, {
      chainId: intent.chainId,
      tokenAddress: intent.tokenAddress,
      receivingAddress: intent.receivingAddress,
      amountTokenAtomic: intent.amountTokenAtomic,
      requiredConfirmations: intent.requiredConfirmations,
    });

    if (!qualifying) {
      if (mismatches.length > 0) {
        for (const mismatch of mismatches) {
          if (mismatch.logIndex < 0 || mismatch.amount <= 0n) continue;
          const receipt = await withTimeout(
            rpc.getTransactionReceipt(mismatch.txHash),
            5_000,
            "mismatchReceipt",
          ).catch(() => null);
          if (!receipt?.blockHash) continue;
          await this.database
            .insert(cryptoTransferEvidence)
            .values({
              intentId: intent.id,
              checkoutSessionId: intent.checkoutSessionId,
              paymentId: intent.paymentId,
              merchantId: intent.merchantId,
              chainInstanceId: intent.chainInstanceId,
              txHash: mismatch.txHash,
              logIndex: mismatch.logIndex,
              blockNumber: BigInt(receipt.blockNumber),
              blockHash: receipt.blockHash,
              fromAddress: intent.receivingAddress,
              toAddress: intent.receivingAddress,
              tokenAddress: intent.tokenAddress,
              amountTokenAtomic: mismatch.amount,
              confirmationState: "mismatched",
              confirmationsObserved: 0,
              matchedExpectedAmount: false,
              diagnosticCode: mismatch.code.slice(0, 80),
              observedAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing();
        }
      }
      const expired = intent.expiresAt.getTime() <= now.getTime();
      if (postConfirmationInvalidation) {
        return this.toSession(intent, expired ? "expired" : "open", "unpaid", null);
      }
      return this.toSession(intent, expired ? "expired" : "open", "unpaid", null);
    }

    const confirmed = qualifying.confirmations >= intent.requiredConfirmations;
    const confirmationState = confirmed
      ? "confirmed"
      : qualifying.confirmations > 0
        ? "confirming"
        : "observed";

    await this.database
      .insert(cryptoTransferEvidence)
      .values({
        intentId: intent.id,
        checkoutSessionId: intent.checkoutSessionId,
        paymentId: intent.paymentId,
        merchantId: intent.merchantId,
        chainInstanceId: intent.chainInstanceId,
        txHash: qualifying.txHash,
        logIndex: qualifying.logIndex,
        blockNumber: qualifying.blockNumber,
        blockHash: qualifying.blockHash,
        fromAddress: qualifying.fromAddress,
        toAddress: qualifying.toAddress,
        tokenAddress: qualifying.tokenAddress,
        amountTokenAtomic: qualifying.amountTokenAtomic,
        confirmationState,
        confirmationsObserved: qualifying.confirmations,
        matchedExpectedAmount: true,
        diagnosticCode: null,
        observedAt: now,
        confirmedAt: confirmed ? now : null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          cryptoTransferEvidence.chainInstanceId,
          cryptoTransferEvidence.txHash,
          cryptoTransferEvidence.logIndex,
        ],
        set: {
          blockNumber: qualifying.blockNumber,
          blockHash: qualifying.blockHash,
          confirmationState,
          confirmationsObserved: qualifying.confirmations,
          matchedExpectedAmount: true,
          confirmedAt: confirmed ? now : null,
          invalidatedAt: null,
          diagnosticCode: null,
          updatedAt: now,
        },
      });

    return this.toSession(
      intent,
      confirmed ? "complete" : "open",
      confirmed ? "paid" : "unpaid",
      confirmed ? now : null,
    );
  }

  verifyWebhook(payload: Buffer, signature: string): VerifiedProviderEvent {
    void payload;
    void signature;
    throw new DefiniteProviderError(
      "Local crypto payments do not use provider webhooks; reconcile from blockchain state",
    );
  }

  private toSession(
    intent: typeof cryptoPaymentIntents.$inferSelect,
    state: ProviderCheckoutSession["state"],
    paymentState: ProviderCheckoutSession["paymentState"],
    confirmedAt: Date | null,
  ): ProviderCheckoutSession {
    return {
      sessionId: intent.providerSessionId,
      paymentIntentId: intent.id,
      url: `${this.publicCheckoutBase()}/crypto/checkout/${intent.providerSessionId}`,
      expiresAt: intent.expiresAt,
      state,
      paymentState,
      confirmedAt,
      amountMinor: intent.amountUsdMinor,
      currency: "USD",
      checkoutSessionId: intent.checkoutSessionId,
      paymentId: intent.paymentId,
      merchantId: intent.merchantId,
      fee: { status: "known", amountMinor: 0n, currency: "USD" },
    };
  }

  private publicCheckoutBase(): string {
    return this.publicAppUrl.replace(/\/$/, "");
  }
}
