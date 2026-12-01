import "dotenv/config";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { ContractFactory, JsonRpcProvider, Wallet } from "ethers";
import { eq } from "drizzle-orm";
import { parseEnv } from "./config.js";
import { createDatabase } from "./db/client.js";
import { cryptoChainDeployments } from "./db/schema.js";
import {
  ANVIL_DEV_PRIVATE_KEY,
  LOCAL_CRYPTO_CHAIN_ID,
  LOCAL_CRYPTO_TOKEN_DECIMALS,
  LOCAL_CRYPTO_TOKEN_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "./modules/payment-providers/crypto/constants.js";
import { createDeploymentIdentityBytes } from "./modules/payment-providers/crypto/identity.js";
import type { InterfaceAbi } from "ethers";
import {
  assertLocalChain,
  assertTrustedDeployment,
  normalizeAddress,
  readOnChainChainInstanceId,
  withTimeout,
} from "./modules/payment-providers/crypto/rpc.js";
import { createLogger, logSanitizedError } from "./logger.js";

const MOCK_USDC_BYTECODE_PATH = path.resolve(
  process.cwd(),
  "../../packages/contracts/out/MockUSDC.sol/MockUSDC.json",
);
const DEPLOYMENT_FILE = path.resolve(process.cwd(), "var/crypto-deployment.json");

interface Artifact {
  abi: InterfaceAbi;
  bytecode: { object: string } | string;
}

interface DeploymentPayload {
  chainId: string;
  chainInstanceId: string;
  tokenAddress: string;
  tokenSymbol: string;
  tokenDecimals: number;
  deployerAddress: string;
  deploymentTxHash: string | null;
}

async function loadArtifact(): Promise<{ abi: InterfaceAbi; bytecode: string }> {
  const raw = JSON.parse(await readFile(MOCK_USDC_BYTECODE_PATH, "utf8")) as Artifact;
  const bytecode =
    typeof raw.bytecode === "string" ? raw.bytecode : String(raw.bytecode.object ?? "");
  if (!bytecode.startsWith("0x")) {
    throw new Error("MockUSDC artifact bytecode missing");
  }
  if (!Array.isArray(raw.abi) || raw.abi.length === 0) {
    throw new Error("MockUSDC artifact ABI missing");
  }
  // Use the forge artifact ABI so the constructor is present for deployment.
  return { abi: raw.abi, bytecode };
}

async function readCachedTokenAddress(): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(DEPLOYMENT_FILE, "utf8")) as {
      tokenAddress?: string;
    };
    if (typeof raw.tokenAddress === "string" && raw.tokenAddress.startsWith("0x")) {
      return normalizeAddress(raw.tokenAddress);
    }
  } catch {
    // Absent or unreadable cache is non-fatal; controlled deploy continues.
  }
  return null;
}

async function writeDeployment(payload: DeploymentPayload): Promise<void> {
  await mkdir(path.dirname(DEPLOYMENT_FILE), { recursive: true });
  await writeFile(DEPLOYMENT_FILE, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function toPayload(row: typeof cryptoChainDeployments.$inferSelect): DeploymentPayload {
  return {
    chainId: row.chainId.toString(),
    chainInstanceId: row.chainInstanceId,
    tokenAddress: row.tokenAddress,
    tokenSymbol: row.tokenSymbol,
    tokenDecimals: row.tokenDecimals,
    deployerAddress: row.deployerAddress,
    deploymentTxHash: row.deploymentTxHash,
  };
}

async function main(): Promise<void> {
  const config = parseEnv({
    ...process.env,
    PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER === "crypto" ? "crypto" : "simulator",
    // Deploy tooling only needs RPC connectivity; allow forcing crypto-shaped env.
    CRYPTO_RPC_URL: process.env.CRYPTO_RPC_URL ?? "http://127.0.0.1:8545",
    CRYPTO_CHAIN_ID: process.env.CRYPTO_CHAIN_ID ?? "31337",
    CRYPTO_CHAIN_INSTANCE_ID: process.env.CRYPTO_CHAIN_INSTANCE_ID ?? "flchain_bootstrap_pending",
    CRYPTO_TOKEN_ADDRESS:
      process.env.CRYPTO_TOKEN_ADDRESS ?? "0x0000000000000000000000000000000000000001",
    CRYPTO_DEMO_FUNDING_ENABLED: process.env.CRYPTO_DEMO_FUNDING_ENABLED ?? "false",
  });
  const logger = createLogger(config.LOG_LEVEL);
  const rpcUrl = process.env.CRYPTO_RPC_URL ?? "http://127.0.0.1:8545";
  const provider = new JsonRpcProvider(rpcUrl, Number(LOCAL_CRYPTO_CHAIN_ID), {
    staticNetwork: true,
  });
  await assertLocalChain(provider, LOCAL_CRYPTO_CHAIN_ID);

  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });

  try {
    const candidateAddresses = new Set<string>();
    if (process.env.CRYPTO_TOKEN_ADDRESS) {
      candidateAddresses.add(normalizeAddress(process.env.CRYPTO_TOKEN_ADDRESS));
    }
    const cached = await readCachedTokenAddress();
    if (cached) candidateAddresses.add(cached);

    const registered = await database.db
      .select()
      .from(cryptoChainDeployments)
      .where(eq(cryptoChainDeployments.chainId, LOCAL_CRYPTO_CHAIN_ID));
    for (const row of registered) {
      candidateAddresses.add(normalizeAddress(row.tokenAddress));
    }

    for (const tokenAddress of candidateAddresses) {
      try {
        const chainInstanceId = await readOnChainChainInstanceId(provider, tokenAddress);
        await assertTrustedDeployment(provider, tokenAddress, chainInstanceId);
        const existing = registered.find(
          (row) =>
            row.chainInstanceId === chainInstanceId &&
            normalizeAddress(row.tokenAddress) === tokenAddress,
        );
        if (existing) {
          // Ordinary restart: persisted chain state still exposes the same identity.
          await writeDeployment(toPayload(existing));
          return;
        }

        // On-chain identity is present but unregistered (for example after DB restore).
        // Do not invent historical evidence for a different identity; register the live one.
        const wallet = new Wallet(
          process.env.CRYPTO_DEPLOYER_PRIVATE_KEY ?? ANVIL_DEV_PRIVATE_KEY,
          provider,
        );
        const now = new Date();
        const [row] = await database.db
          .insert(cryptoChainDeployments)
          .values({
            chainId: LOCAL_CRYPTO_CHAIN_ID,
            chainInstanceId,
            tokenAddress,
            tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
            tokenDecimals: LOCAL_CRYPTO_TOKEN_DECIMALS,
            tokenName: LOCAL_CRYPTO_TOKEN_NAME,
            deployerAddress: normalizeAddress(wallet.address),
            deploymentTxHash: null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!row) throw new Error("Failed to persist crypto deployment");
        logger.info({ chainInstanceId, tokenAddress }, "Registered existing local Mock USDC");
        await writeDeployment(toPayload(row));
        return;
      } catch {
        // Candidate missing, incompatible, or pre-identity contract — try the next address.
      }
    }

    const artifact = await loadArtifact();
    const wallet = new Wallet(
      process.env.CRYPTO_DEPLOYER_PRIVATE_KEY ?? ANVIL_DEV_PRIVATE_KEY,
      provider,
    );
    const deploymentIdentity = createDeploymentIdentityBytes();
    const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
    const initialSupply = 1_000_000_000_000n;
    const contract = await withTimeout(
      factory.deploy(wallet.address, initialSupply, deploymentIdentity),
      20_000,
      "deploy",
    );
    await withTimeout(contract.waitForDeployment(), 20_000, "waitForDeployment");
    const tokenAddress = normalizeAddress(await contract.getAddress());
    // Read-back proves the immutable identity is present in blockchain state.
    const chainInstanceId = await readOnChainChainInstanceId(provider, tokenAddress);
    await assertTrustedDeployment(provider, tokenAddress, chainInstanceId);
    const deploymentTxHash = contract.deploymentTransaction()?.hash ?? null;
    const now = new Date();
    const [row] = await database.db
      .insert(cryptoChainDeployments)
      .values({
        chainId: LOCAL_CRYPTO_CHAIN_ID,
        chainInstanceId,
        tokenAddress,
        tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
        tokenDecimals: LOCAL_CRYPTO_TOKEN_DECIMALS,
        tokenName: LOCAL_CRYPTO_TOKEN_NAME,
        deployerAddress: normalizeAddress(wallet.address),
        deploymentTxHash,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("Failed to persist crypto deployment");

    logger.info({ chainInstanceId, tokenAddress }, "Deployed local Mock USDC");
    await writeDeployment(toPayload(row));
  } finally {
    await database.close();
  }
}

void main().catch((error: unknown) => {
  logSanitizedError(createLogger(), "Crypto deploy failed", error);
  process.exitCode = 1;
});
