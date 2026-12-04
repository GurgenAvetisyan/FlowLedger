import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Contract } from "ethers";
import type { Database } from "../../../db/client.js";
import {
  checkoutSessions,
  cryptoPaymentIntents,
  cryptoSubmissionIntents,
  cryptoTransferEvidence,
  payments,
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

type Db = Database["db"];

export type DemoSubmitResult =
  | {
      outcome: "submitted" | "already_submitted";
      txHash: string;
      state: "broadcast" | "mined" | "ambiguous";
    }
  | { outcome: "rejected"; reason: string };

/**
 * Process-local FIFO mutex keyed by `(chainInstanceId, fromAddress)` to serialize
 * concurrent demo broadcasts from the same signer before entering the cross-process
 * PostgreSQL advisory lock.
 */
const signerQueues = new Map<string, Promise<void>>();

async function withLocalSignerMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = signerQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  signerQueues.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (signerQueues.get(key) === tail) {
      signerQueues.delete(key);
    }
  }
}

function isDefinitePreBroadcastRejection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (
    code === "NONCE_EXPIRED" ||
    code === "INSUFFICIENT_FUNDS" ||
    code === "CALL_EXCEPTION" ||
    code === "INVALID_ARGUMENT"
  ) {
    return true;
  }
  const message = error.message.toLowerCase();
  return (
    message.includes("nonce too low") ||
    message.includes("insufficient funds") ||
    message.includes("execution reverted") ||
    message.includes("intrinsic gas too low")
  );
}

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

    const [precheck] = await this.database
      .select({
        intent: cryptoPaymentIntents,
        checkout: checkoutSessions,
        paymentStatus: payments.status,
      })
      .from(cryptoPaymentIntents)
      .innerJoin(checkoutSessions, eq(checkoutSessions.id, cryptoPaymentIntents.checkoutSessionId))
      .innerJoin(payments, eq(payments.id, cryptoPaymentIntents.paymentId))
      .where(eq(cryptoPaymentIntents.providerSessionId, input.providerSessionId))
      .limit(1);
    if (!precheck) return { outcome: "rejected", reason: "checkout_not_found" };
    if (precheck.checkout.publicToken !== input.checkoutToken) {
      return { outcome: "rejected", reason: "capability_mismatch" };
    }
    if (precheck.paymentStatus === "succeeded") {
      return { outcome: "rejected", reason: "payment_already_settled" };
    }
    if (
      precheck.checkout.status !== "pending" ||
      precheck.intent.expiresAt.getTime() <= Date.now()
    ) {
      return { outcome: "rejected", reason: "checkout_expired" };
    }
    if (precheck.intent.chainInstanceId !== this.config.chainInstanceId) {
      return { outcome: "rejected", reason: "chain_instance_mismatch" };
    }

    const rpc = createCryptoProvider(this.config);
    await assertLocalChain(rpc, this.config.chainId);
    await assertTrustedDeployment(rpc, this.config.tokenAddress, this.config.chainInstanceId);
    const wallet = createDemoWallet(rpc, this.config.demoPrivateKey);
    if (normalizeAddress(wallet.address) !== normalizeAddress(ANVIL_DEV_ADDRESS)) {
      return { outcome: "rejected", reason: "unauthorized_demo_signer" };
    }
    const fromAddress = normalizeAddress(wallet.address);

    const claim = await this.database.transaction(async (transaction) => {
      const [lockedIntent] = await transaction
        .select()
        .from(cryptoPaymentIntents)
        .where(eq(cryptoPaymentIntents.providerSessionId, input.providerSessionId))
        .for("update")
        .limit(1);
      if (!lockedIntent) {
        return {
          kind: "done" as const,
          result: { outcome: "rejected", reason: "checkout_not_found" } satisfies DemoSubmitResult,
        };
      }

      const [lockedLinks] = await transaction
        .select({
          checkoutStatus: checkoutSessions.status,
          publicToken: checkoutSessions.publicToken,
          paymentStatus: payments.status,
        })
        .from(checkoutSessions)
        .innerJoin(payments, eq(payments.id, checkoutSessions.paymentId))
        .where(eq(checkoutSessions.id, lockedIntent.checkoutSessionId))
        .limit(1);
      if (!lockedLinks) {
        return {
          kind: "done" as const,
          result: { outcome: "rejected", reason: "checkout_not_found" } satisfies DemoSubmitResult,
        };
      }
      if (lockedLinks.publicToken !== input.checkoutToken) {
        return {
          kind: "done" as const,
          result: { outcome: "rejected", reason: "capability_mismatch" } satisfies DemoSubmitResult,
        };
      }
      if (lockedLinks.paymentStatus === "succeeded") {
        return {
          kind: "done" as const,
          result: {
            outcome: "rejected",
            reason: "payment_already_settled",
          } satisfies DemoSubmitResult,
        };
      }
      if (
        lockedLinks.checkoutStatus !== "pending" ||
        lockedIntent.expiresAt.getTime() <= Date.now()
      ) {
        return {
          kind: "done" as const,
          result: { outcome: "rejected", reason: "checkout_expired" } satisfies DemoSubmitResult,
        };
      }
      if (lockedIntent.chainInstanceId !== this.config.chainInstanceId) {
        return {
          kind: "done" as const,
          result: {
            outcome: "rejected",
            reason: "chain_instance_mismatch",
          } satisfies DemoSubmitResult,
        };
      }

      const existingSubmissions = await transaction
        .select()
        .from(cryptoSubmissionIntents)
        .where(eq(cryptoSubmissionIntents.paymentIntentId, lockedIntent.id))
        .orderBy(desc(cryptoSubmissionIntents.createdAt), desc(cryptoSubmissionIntents.id));

      const sameKey = existingSubmissions.find(
        (row) => row.idempotencyKey === input.idempotencyKey,
      );
      if (sameKey) {
        if (sameKey.txHash && sameKey.state !== "failed") {
          return {
            kind: "done" as const,
            result: {
              outcome: "already_submitted",
              txHash: sameKey.txHash,
              state:
                sameKey.state === "mined"
                  ? "mined"
                  : sameKey.state === "ambiguous"
                    ? "ambiguous"
                    : "broadcast",
            } satisfies DemoSubmitResult,
          };
        }
        if (sameKey.state === "ambiguous") {
          return {
            kind: "done" as const,
            result: {
              outcome: "rejected",
              reason: "ambiguous_prior_submission",
            } satisfies DemoSubmitResult,
          };
        }
        if (sameKey.state === "intent_recorded" || sameKey.state === "broadcast") {
          return {
            kind: "done" as const,
            result: {
              outcome: "rejected",
              reason: "submission_in_progress",
            } satisfies DemoSubmitResult,
          };
        }
      }

      const activePrior = existingSubmissions.find((row) => row.state !== "failed");
      if (activePrior) {
        if (activePrior.state === "ambiguous") {
          return {
            kind: "done" as const,
            result: {
              outcome: "rejected",
              reason: "ambiguous_prior_submission",
            } satisfies DemoSubmitResult,
          };
        }
        if (activePrior.state === "intent_recorded" || activePrior.state === "broadcast") {
          return {
            kind: "done" as const,
            result: {
              outcome: "rejected",
              reason: "submission_in_progress",
            } satisfies DemoSubmitResult,
          };
        }
        return {
          kind: "done" as const,
          result: { outcome: "rejected", reason: "already_funded" } satisfies DemoSubmitResult,
        };
      }

      const [existingEvidence] = await transaction
        .select({ id: cryptoTransferEvidence.id })
        .from(cryptoTransferEvidence)
        .where(
          and(
            eq(cryptoTransferEvidence.intentId, lockedIntent.id),
            eq(cryptoTransferEvidence.matchedExpectedAmount, true),
            inArray(cryptoTransferEvidence.confirmationState, [
              "observed",
              "confirming",
              "confirmed",
            ]),
          ),
        )
        .limit(1);
      if (existingEvidence) {
        return {
          kind: "done" as const,
          result: {
            outcome: "rejected",
            reason: "transfer_already_observed",
          } satisfies DemoSubmitResult,
        };
      }

      if (sameKey?.state === "failed") {
        return {
          kind: "done" as const,
          result: {
            outcome: "rejected",
            reason: "prior_attempt_failed",
          } satisfies DemoSubmitResult,
        };
      }

      const now = new Date();
      const toAddress = normalizeAddress(lockedIntent.receivingAddress);
      const [created] = await transaction
        .insert(cryptoSubmissionIntents)
        .values({
          paymentIntentId: lockedIntent.id,
          idempotencyKey: input.idempotencyKey,
          state: "intent_recorded",
          fromAddress,
          toAddress,
          amountTokenAtomic: lockedIntent.amountTokenAtomic,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!created) {
        return {
          kind: "done" as const,
          result: {
            outcome: "rejected",
            reason: "submission_persist_failed",
          } satisfies DemoSubmitResult,
        };
      }

      return {
        kind: "proceed" as const,
        submissionId: created.id,
        tokenAddress: normalizeAddress(lockedIntent.tokenAddress),
        amountTokenAtomic: lockedIntent.amountTokenAtomic,
        toAddress,
        chainInstanceId: lockedIntent.chainInstanceId,
      };
    });

    if (claim.kind === "done") return claim.result;

    const { submissionId, tokenAddress, amountTokenAtomic, toAddress, chainInstanceId } = claim;
    const token = new Contract(tokenAddress, MOCK_USDC_ABI, wallet);
    const signerLockKey = `crypto_signer:${chainInstanceId}:${fromAddress}`;

    let txHash: string | undefined;
    let allocatedNonce: number | undefined;
    let broadcastAttempted = false;
    let txResponse: { hash: string; wait: () => Promise<{ status?: number } | null> } | undefined;

    try {
      // Serialize nonce allocation and transaction broadcast per `(chainInstanceId, fromAddress)`
      // across both concurrent promises in this process and peer API instances via a PostgreSQL
      // transaction-scoped advisory lock. Waiting for mining occurs outside this lock.
      const broadcastOutcome = await withLocalSignerMutex(signerLockKey, async () =>
        this.database.transaction(async (transaction) => {
          await transaction.execute(sql`select pg_advisory_xact_lock(hashtext(${signerLockKey}))`);

          const [maxNonceRow] = await transaction
            .select({
              maxNonce: sql<number | null>`max(${cryptoSubmissionIntents.nonce})`,
            })
            .from(cryptoSubmissionIntents)
            .innerJoin(
              cryptoPaymentIntents,
              eq(cryptoPaymentIntents.id, cryptoSubmissionIntents.paymentIntentId),
            )
            .where(
              and(
                eq(cryptoPaymentIntents.chainInstanceId, chainInstanceId),
                eq(cryptoSubmissionIntents.fromAddress, fromAddress),
                inArray(cryptoSubmissionIntents.state, ["broadcast", "mined", "ambiguous"]),
                isNotNull(cryptoSubmissionIntents.nonce),
              ),
            );

          const rpcNonce = await withTimeout(wallet.getNonce("pending"), 5_000, "getNonce");
          const maxDbNonce =
            maxNonceRow?.maxNonce !== null && maxNonceRow?.maxNonce !== undefined
              ? Number(maxNonceRow.maxNonce)
              : null;
          const nonce = maxDbNonce !== null ? Math.max(rpcNonce, maxDbNonce + 1) : rpcNonce;
          allocatedNonce = nonce;

          const [claimed] = await transaction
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
            const [current] = await transaction
              .select()
              .from(cryptoSubmissionIntents)
              .where(eq(cryptoSubmissionIntents.id, submissionId))
              .limit(1);
            if (current?.txHash) {
              return {
                kind: "done" as const,
                result: {
                  outcome: "already_submitted",
                  txHash: current.txHash,
                  state: current.state === "mined" ? "mined" : "broadcast",
                } satisfies DemoSubmitResult,
              };
            }
            if (current?.state === "ambiguous") {
              return {
                kind: "done" as const,
                result: {
                  outcome: "rejected",
                  reason: "ambiguous_prior_submission",
                } satisfies DemoSubmitResult,
              };
            }
            return {
              kind: "done" as const,
              result: {
                outcome: "rejected",
                reason: "submission_in_progress",
              } satisfies DemoSubmitResult,
            };
          }

          const transferFn = token.transfer?.bind(token);
          if (!transferFn) {
            return {
              kind: "done" as const,
              result: {
                outcome: "rejected",
                reason: "token_abi_mismatch",
              } satisfies DemoSubmitResult,
            };
          }

          broadcastAttempted = true;
          const response = (await withTimeout(
            Promise.resolve(transferFn(toAddress, amountTokenAtomic, { nonce })),
            this.config.requestTimeoutMs,
            "token.transfer",
          )) as { hash: string; wait: () => Promise<{ status?: number } | null> };
          txHash = String(response.hash);

          await transaction
            .update(cryptoSubmissionIntents)
            .set({ state: "broadcast", txHash, updatedAt: new Date() })
            .where(eq(cryptoSubmissionIntents.id, submissionId));

          return { kind: "broadcast" as const, response, txHash };
        }),
      );

      if (broadcastOutcome.kind === "done") return broadcastOutcome.result;
      txResponse = broadcastOutcome.response;
      txHash = broadcastOutcome.txHash;

      const receipt = await withTimeout(txResponse.wait(), this.config.requestTimeoutMs, "tx.wait");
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
    } catch (error) {
      // Never downgrade an ambiguous broadcast outcome to "failed" (which would
      // permit a duplicate retry). Only definite pre-broadcast rejections fail cleanly.
      const ambiguous =
        Boolean(txHash) || (broadcastAttempted && !isDefinitePreBroadcastRejection(error));
      await this.database
        .update(cryptoSubmissionIntents)
        .set({
          state: ambiguous ? "ambiguous" : "failed",
          ...(ambiguous && allocatedNonce !== undefined ? { nonce: allocatedNonce } : {}),
          txHash: txHash ?? null,
          failureReason: ambiguous ? "broadcast_outcome_unknown" : "broadcast_failed",
          updatedAt: new Date(),
        })
        .where(eq(cryptoSubmissionIntents.id, submissionId));
      if (txHash) {
        return { outcome: "submitted", txHash, state: "ambiguous" };
      }
      return {
        outcome: "rejected",
        reason: ambiguous ? "ambiguous_broadcast_outcome" : "broadcast_failed",
      };
    }
  }
}
