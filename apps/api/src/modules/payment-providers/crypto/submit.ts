import { and, eq } from "drizzle-orm";
import type { Database } from "../../../db/client.js";
import {
  checkoutSessions,
  cryptoPaymentIntents,
  cryptoSubmissionIntents,
} from "../../../db/schema.js";
import { ANVIL_DEV_ADDRESS, MOCK_USDC_ABI } from "./constants.js";
import {
  assertLocalChain,
  assertTrustedDeployment,
  createCryptoProvider,
  createDemoWallet,
  normalizeAddress,
  type CryptoRpcConfig,
  withTimeout,
} from "./rpc.js";
import { Contract } from "ethers";

type Db = Database["db"];

export type DemoSubmitResult =
  | {
      outcome: "submitted" | "already_submitted";
      txHash: string;
      state: "broadcast" | "mined" | "ambiguous";
    }
  | { outcome: "rejected"; reason: string };

export class CryptoDemoSubmitter {
  constructor(
    private readonly database: Db,
    private readonly config: CryptoRpcConfig,
  ) {}

  async sendTestTokens(input: {
    providerSessionId: string;
    checkoutToken: string;
    idempotencyKey: string;
  }): Promise<DemoSubmitResult> {
    if (!this.config.demoFundingEnabled) {
      return { outcome: "rejected", reason: "demo_funding_disabled" };
    }

    const [intent] = await this.database
      .select({
        intent: cryptoPaymentIntents,
        checkout: checkoutSessions,
      })
      .from(cryptoPaymentIntents)
      .innerJoin(checkoutSessions, eq(checkoutSessions.id, cryptoPaymentIntents.checkoutSessionId))
      .where(eq(cryptoPaymentIntents.providerSessionId, input.providerSessionId))
      .limit(1);
    if (!intent) return { outcome: "rejected", reason: "checkout_not_found" };
    if (intent.checkout.publicToken !== input.checkoutToken) {
      return { outcome: "rejected", reason: "capability_mismatch" };
    }
    if (intent.checkout.status !== "pending" || intent.intent.expiresAt.getTime() <= Date.now()) {
      return { outcome: "rejected", reason: "checkout_expired" };
    }
    if (intent.intent.chainInstanceId !== this.config.chainInstanceId) {
      return { outcome: "rejected", reason: "chain_instance_mismatch" };
    }

    const existing = await this.database
      .select()
      .from(cryptoSubmissionIntents)
      .where(
        and(
          eq(cryptoSubmissionIntents.paymentIntentId, intent.intent.id),
          eq(cryptoSubmissionIntents.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1);
    if (existing[0]?.txHash) {
      return {
        outcome: "already_submitted",
        txHash: existing[0].txHash,
        state: existing[0].state === "mined" ? "mined" : "broadcast",
      };
    }
    if (existing[0]?.state === "ambiguous") {
      return { outcome: "rejected", reason: "ambiguous_prior_submission" };
    }

    const rpc = createCryptoProvider(this.config);
    await assertLocalChain(rpc, this.config.chainId);
    await assertTrustedDeployment(rpc, this.config.tokenAddress, this.config.chainInstanceId);
    const wallet = createDemoWallet(rpc, this.config.demoPrivateKey);
    if (normalizeAddress(wallet.address) !== normalizeAddress(ANVIL_DEV_ADDRESS)) {
      return { outcome: "rejected", reason: "unauthorized_demo_signer" };
    }
    const token = new Contract(normalizeAddress(intent.intent.tokenAddress), MOCK_USDC_ABI, wallet);
    const now = new Date();
    const fromAddress = normalizeAddress(wallet.address);
    const toAddress = normalizeAddress(intent.intent.receivingAddress);

    let submissionId = existing[0]?.id;
    if (!submissionId) {
      const [created] = await this.database
        .insert(cryptoSubmissionIntents)
        .values({
          paymentIntentId: intent.intent.id,
          idempotencyKey: input.idempotencyKey,
          state: "intent_recorded",
          fromAddress,
          toAddress,
          amountTokenAtomic: intent.intent.amountTokenAtomic,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (created) {
        submissionId = created.id;
      } else {
        const [raced] = await this.database
          .select()
          .from(cryptoSubmissionIntents)
          .where(
            and(
              eq(cryptoSubmissionIntents.paymentIntentId, intent.intent.id),
              eq(cryptoSubmissionIntents.idempotencyKey, input.idempotencyKey),
            ),
          )
          .limit(1);
        if (raced?.txHash) {
          return {
            outcome: "already_submitted",
            txHash: raced.txHash,
            state: raced.state === "mined" ? "mined" : "broadcast",
          };
        }
        if (raced?.state === "ambiguous") {
          return { outcome: "rejected", reason: "ambiguous_prior_submission" };
        }
        // Another request owns the intent row; do not broadcast a second transfer.
        return {
          outcome: "rejected",
          reason: raced ? "submission_in_progress" : "submission_persist_failed",
        };
      }
    }
    if (!submissionId) return { outcome: "rejected", reason: "submission_persist_failed" };

    let txHash: string | undefined;
    try {
      const nonce = await withTimeout(wallet.getNonce("pending"), 5_000, "getNonce");
      const [claimed] = await this.database
        .update(cryptoSubmissionIntents)
        .set({ nonce, state: "broadcast", updatedAt: new Date() })
        .where(
          and(
            eq(cryptoSubmissionIntents.id, submissionId),
            eq(cryptoSubmissionIntents.state, "intent_recorded"),
          ),
        )
        .returning();
      if (!claimed) {
        const [current] = await this.database
          .select()
          .from(cryptoSubmissionIntents)
          .where(eq(cryptoSubmissionIntents.id, submissionId))
          .limit(1);
        if (current?.txHash) {
          return {
            outcome: "already_submitted",
            txHash: current.txHash,
            state: current.state === "mined" ? "mined" : "broadcast",
          };
        }
        if (current?.state === "ambiguous") {
          return { outcome: "rejected", reason: "ambiguous_prior_submission" };
        }
        return { outcome: "rejected", reason: "submission_in_progress" };
      }

      const transferFn = token.transfer?.bind(token);
      if (!transferFn) {
        return { outcome: "rejected", reason: "token_abi_mismatch" };
      }
      const response = (await withTimeout(
        Promise.resolve(transferFn(toAddress, intent.intent.amountTokenAtomic, { nonce })),
        this.config.requestTimeoutMs,
        "token.transfer",
      )) as { hash: string; wait: () => Promise<{ status?: number } | null> };
      txHash = String(response.hash);
      await this.database
        .update(cryptoSubmissionIntents)
        .set({ state: "broadcast", txHash, updatedAt: new Date() })
        .where(eq(cryptoSubmissionIntents.id, submissionId));

      const receipt = await withTimeout(response.wait(), this.config.requestTimeoutMs, "tx.wait");
      if (receipt?.status === 1) {
        await this.database
          .update(cryptoSubmissionIntents)
          .set({ state: "mined", updatedAt: new Date() })
          .where(eq(cryptoSubmissionIntents.id, submissionId));
        return { outcome: "submitted", txHash, state: "mined" };
      }
      await this.database
        .update(cryptoSubmissionIntents)
        .set({ state: "failed", failureReason: "transfer_reverted", updatedAt: new Date() })
        .where(eq(cryptoSubmissionIntents.id, submissionId));
      return { outcome: "rejected", reason: "transfer_reverted" };
    } catch {
      await this.database
        .update(cryptoSubmissionIntents)
        .set({
          state: txHash ? "ambiguous" : "failed",
          txHash: txHash ?? null,
          failureReason: txHash ? "broadcast_outcome_unknown" : "broadcast_failed",
          updatedAt: new Date(),
        })
        .where(eq(cryptoSubmissionIntents.id, submissionId));
      if (txHash) {
        return { outcome: "submitted", txHash, state: "ambiguous" };
      }
      return { outcome: "rejected", reason: "broadcast_failed" };
    }
  }
}
