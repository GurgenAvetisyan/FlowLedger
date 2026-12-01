import { Contract, JsonRpcProvider, Wallet, getAddress, isAddress } from "ethers";
import { ANVIL_DEV_PRIVATE_KEY, LOCAL_CRYPTO_CHAIN_ID, MOCK_USDC_ABI } from "./constants.js";

export interface CryptoRpcConfig {
  rpcUrl: string;
  chainId: bigint;
  requestTimeoutMs: number;
  tokenAddress: string;
  chainInstanceId: string;
  requiredConfirmations: number;
  demoFundingEnabled: boolean;
  demoPrivateKey: string;
}

export function normalizeAddress(value: string): string {
  if (!isAddress(value)) {
    throw new Error("Invalid Ethereum address");
  }
  return getAddress(value);
}

export function createCryptoProvider(config: CryptoRpcConfig): JsonRpcProvider {
  const network = { chainId: Number(config.chainId), name: "flowledger-local" };
  return new JsonRpcProvider(config.rpcUrl, network, {
    staticNetwork: true,
    batchMaxCount: 1,
  });
}

export async function assertLocalChain(
  provider: JsonRpcProvider,
  expectedChainId: bigint,
): Promise<void> {
  const network = await withTimeout(provider.getNetwork(), 5_000, "RPC getNetwork");
  if (network.chainId !== expectedChainId) {
    throw new Error("Configured RPC is not the allowlisted local chain");
  }
  if (expectedChainId !== LOCAL_CRYPTO_CHAIN_ID) {
    throw new Error("Only the local Anvil chain ID is supported");
  }
}

export async function loadTokenContract(
  provider: JsonRpcProvider,
  tokenAddress: string,
): Promise<Contract> {
  return new Contract(normalizeAddress(tokenAddress), MOCK_USDC_ABI, provider);
}

export async function assertTrustedToken(
  provider: JsonRpcProvider,
  tokenAddress: string,
): Promise<void> {
  const token = await loadTokenContract(provider, tokenAddress);
  const decimalsFn = token.decimals?.bind(token);
  const symbolFn = token.symbol?.bind(token);
  if (!decimalsFn || !symbolFn) {
    throw new Error("Trusted token ABI mismatch");
  }
  const [decimals, symbol] = await Promise.all([
    withTimeout(Promise.resolve(decimalsFn()), 5_000, "token.decimals"),
    withTimeout(Promise.resolve(symbolFn()), 5_000, "token.symbol"),
  ]);
  if (Number(decimals) !== 6) {
    throw new Error("Trusted token decimals mismatch");
  }
  if (String(symbol) !== "mUSDC") {
    throw new Error("Trusted token symbol mismatch");
  }
}

export function createDemoWallet(provider: JsonRpcProvider, privateKey = ANVIL_DEV_PRIVATE_KEY) {
  return new Wallet(privateKey, provider);
}

export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
