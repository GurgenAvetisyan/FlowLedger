import { Interface, ZeroAddress, type JsonRpcProvider, type Log, zeroPadValue } from "ethers";
import { ERC20_TRANSFER_TOPIC, MOCK_USDC_ABI } from "./constants.js";
import { normalizeAddress, withTimeout } from "./rpc.js";

const transferInterface = new Interface(MOCK_USDC_ABI);

export interface QualifyingTransfer {
  txHash: string;
  logIndex: number;
  blockNumber: bigint;
  blockHash: string;
  fromAddress: string;
  toAddress: string;
  tokenAddress: string;
  amountTokenAtomic: bigint;
  confirmations: number;
  receiptStatus: number;
}

export interface TransferMismatch {
  code: string;
  txHash: string;
  logIndex: number;
  amount: bigint;
  fromAddress: string;
}

export interface IntentExpectation {
  chainId: bigint;
  tokenAddress: string;
  receivingAddress: string;
  amountTokenAtomic: bigint;
  requiredConfirmations: number;
}

export async function verifyQualifyingTransfer(
  provider: JsonRpcProvider,
  expectation: IntentExpectation,
  txHashHint?: string | null,
): Promise<{
  qualifying: QualifyingTransfer | null;
  mismatches: TransferMismatch[];
}> {
  const latestBlock = await withTimeout(provider.getBlockNumber(), 5_000, "getBlockNumber");
  const token = normalizeAddress(expectation.tokenAddress);
  const receiving = normalizeAddress(expectation.receivingAddress);
  const mismatches: TransferMismatch[] = [];

  const logs: Log[] = txHashHint
    ? await (async () => {
        const receipt = await withTimeout(
          provider.getTransactionReceipt(txHashHint),
          5_000,
          "receipt",
        );
        if (!receipt) return [] as Log[];
        if (receipt.status !== 1) {
          mismatches.push({
            code: "reverted_transaction",
            txHash: receipt.hash,
            logIndex: -1,
            amount: 0n,
            fromAddress: receipt.from ? normalizeAddress(receipt.from) : ZeroAddress,
          });
          return [] as Log[];
        }
        return receipt.logs.filter(
          (log) =>
            normalizeAddress(log.address) === token &&
            log.topics[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC,
        );
      })()
    : await withTimeout(
        provider.getLogs({
          address: token,
          fromBlock: Math.max(0, latestBlock - 5_000),
          toBlock: latestBlock,
          topics: [ERC20_TRANSFER_TOPIC, null, topicAddress(receiving)],
        }),
        8_000,
        "getLogs",
      );

  let qualifying: QualifyingTransfer | null = null;
  for (const log of logs) {
    const parsed = parseTransferLog(log);
    if (!parsed) continue;
    if (normalizeAddress(log.address) !== token) {
      mismatches.push({
        code: "wrong_token",
        txHash: log.transactionHash,
        logIndex: log.index,
        amount: parsed.amount,
        fromAddress: parsed.from,
      });
      continue;
    }
    if (parsed.to !== receiving) {
      mismatches.push({
        code: "wrong_recipient",
        txHash: log.transactionHash,
        logIndex: log.index,
        amount: parsed.amount,
        fromAddress: parsed.from,
      });
      continue;
    }
    if (parsed.amount !== expectation.amountTokenAtomic) {
      mismatches.push({
        code: parsed.amount < expectation.amountTokenAtomic ? "underpayment" : "overpayment",
        txHash: log.transactionHash,
        logIndex: log.index,
        amount: parsed.amount,
        fromAddress: parsed.from,
      });
      continue;
    }

    const receipt = await withTimeout(
      provider.getTransactionReceipt(log.transactionHash),
      5_000,
      "receipt",
    );
    if (!receipt || receipt.status !== 1) {
      mismatches.push({
        code: "reverted_transaction",
        txHash: log.transactionHash,
        logIndex: log.index,
        amount: parsed.amount,
        fromAddress: parsed.from,
      });
      continue;
    }
    // Verify the receipt's block hash is the canonical block at receipt.blockNumber.
    const canonicalBlock = await withTimeout(
      provider.getBlock(Number(receipt.blockNumber)),
      5_000,
      "getBlock",
    );
    if (!canonicalBlock || canonicalBlock.hash !== receipt.blockHash) {
      mismatches.push({
        code: "non_canonical_block",
        txHash: log.transactionHash,
        logIndex: log.index,
        amount: parsed.amount,
        fromAddress: parsed.from,
      });
      continue;
    }
    const confirmations = latestBlock - Number(receipt.blockNumber) + 1;
    const candidate: QualifyingTransfer = {
      txHash: receipt.hash,
      logIndex: log.index,
      blockNumber: BigInt(receipt.blockNumber),
      blockHash: receipt.blockHash,
      fromAddress: parsed.from,
      toAddress: parsed.to,
      tokenAddress: token,
      amountTokenAtomic: parsed.amount,
      confirmations: Math.max(0, confirmations),
      receiptStatus: Number(receipt.status ?? 0),
    };
    if (!qualifying) {
      qualifying = candidate;
    }
  }

  return { qualifying, mismatches };
}

function parseTransferLog(log: Log): { from: string; to: string; amount: bigint } | null {
  try {
    const parsed = transferInterface.parseLog({
      topics: log.topics as string[],
      data: log.data,
    });
    if (!parsed || parsed.name !== "Transfer") return null;
    return {
      from: normalizeAddress(String(parsed.args.from)),
      to: normalizeAddress(String(parsed.args.to)),
      amount: BigInt(parsed.args.value),
    };
  } catch {
    return null;
  }
}

function topicAddress(address: string): string {
  return zeroPadValue(normalizeAddress(address), 32);
}
