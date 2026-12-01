import { randomBytes } from "node:crypto";

const ZERO_BYTES32 = `0x${"0".repeat(64)}`;
const CHAIN_INSTANCE_PATTERN = /^flchain_[a-f0-9]{64}$/;

/** Format an on-chain deployment identity as the application chain-instance id. */
export function chainInstanceIdFromDeploymentIdentity(deploymentIdentity: string): string {
  const normalized = normalizeDeploymentIdentity(deploymentIdentity);
  return `flchain_${normalized.slice(2)}`;
}

export function normalizeDeploymentIdentity(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const hex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (!/^[a-f0-9]{64}$/.test(hex)) {
    throw new Error("Invalid deployment identity");
  }
  const withPrefix = `0x${hex}`;
  if (withPrefix === ZERO_BYTES32) {
    throw new Error("Deployment identity must be non-zero");
  }
  return withPrefix;
}

export function createDeploymentIdentityBytes(): string {
  return normalizeDeploymentIdentity(`0x${randomBytes(32).toString("hex")}`);
}

export function assertValidChainInstanceId(chainInstanceId: string): void {
  if (!CHAIN_INSTANCE_PATTERN.test(chainInstanceId)) {
    throw new Error("Invalid chain instance id");
  }
}

export function deploymentIdentityFromChainInstanceId(chainInstanceId: string): string {
  assertValidChainInstanceId(chainInstanceId);
  return normalizeDeploymentIdentity(`0x${chainInstanceId.slice("flchain_".length)}`);
}
