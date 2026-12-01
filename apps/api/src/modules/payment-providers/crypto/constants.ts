export const LOCAL_CRYPTO_PROVIDER_ID = "local_crypto" as const;
export const LOCAL_CRYPTO_CHAIN_ID = 31337n;
export const LOCAL_CRYPTO_NETWORK_NAME = "FlowLedger Local Anvil";
export const LOCAL_CRYPTO_TOKEN_SYMBOL = "mUSDC";
export const LOCAL_CRYPTO_TOKEN_NAME = "FlowLedger Test USD";
export const LOCAL_CRYPTO_TOKEN_DECIMALS = 6;
export const LOCAL_CRYPTO_SESSION_PREFIX = "cs_crypto_";

/** Well-known Anvil account #0 — local demonstration only. Never reuse on public networks. */
export const ANVIL_DEV_PRIVATE_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const ANVIL_DEV_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as const;

export const MOCK_USDC_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
  "function deploymentIdentity() view returns (bytes32)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
] as const;
