import "dotenv/config";
import { createHash } from "node:crypto";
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
import type { InterfaceAbi } from "ethers";
import {
  assertLocalChain,
  assertTrustedToken,
  normalizeAddress,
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

  const genesis = await withTimeout(provider.getBlock(0), 5_000, "genesis");
  if (!genesis?.hash) throw new Error("Unable to read local genesis block hash");
  const chainInstanceId = `flchain_${createHash("sha256").update(genesis.hash).digest("hex").slice(0, 24)}`;

  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });

  try {
    const existing = await database.db
      .select()
      .from(cryptoChainDeployments)
      .where(eq(cryptoChainDeployments.chainInstanceId, chainInstanceId))
      .limit(1);
    if (existing[0]) {
      await assertTrustedToken(provider, existing[0].tokenAddress);
      const payload = {
        chainId: existing[0].chainId.toString(),
        chainInstanceId: existing[0].chainInstanceId,
        tokenAddress: existing[0].tokenAddress,
        tokenSymbol: existing[0].tokenSymbol,
        tokenDecimals: existing[0].tokenDecimals,
        deployerAddress: existing[0].deployerAddress,
        deploymentTxHash: existing[0].deploymentTxHash,
      };
      await mkdir(path.dirname(DEPLOYMENT_FILE), { recursive: true });
      await writeFile(DEPLOYMENT_FILE, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return;
    }

    const artifact = await loadArtifact();
    const wallet = new Wallet(
      process.env.CRYPTO_DEPLOYER_PRIVATE_KEY ?? ANVIL_DEV_PRIVATE_KEY,
      provider,
    );
    const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
    const initialSupply = 1_000_000_000_000n;
    const contract = await withTimeout(
      factory.deploy(wallet.address, initialSupply),
      20_000,
      "deploy",
    );
    await withTimeout(contract.waitForDeployment(), 20_000, "waitForDeployment");
    const tokenAddress = normalizeAddress(await contract.getAddress());
    await assertTrustedToken(provider, tokenAddress);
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

    const payload = {
      chainId: row.chainId.toString(),
      chainInstanceId: row.chainInstanceId,
      tokenAddress: row.tokenAddress,
      tokenSymbol: row.tokenSymbol,
      tokenDecimals: row.tokenDecimals,
      deployerAddress: row.deployerAddress,
      deploymentTxHash: row.deploymentTxHash,
    };
    await mkdir(path.dirname(DEPLOYMENT_FILE), { recursive: true });
    await writeFile(DEPLOYMENT_FILE, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    logger.info({ chainInstanceId, tokenAddress }, "Deployed local Mock USDC");
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } finally {
    await database.close();
  }
}

void main().catch((error: unknown) => {
  logSanitizedError(createLogger(), "Crypto deploy failed", error);
  process.exitCode = 1;
});
