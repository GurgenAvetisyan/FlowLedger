import { describe, expect, it } from "vitest";
import {
  assertValidChainInstanceId,
  chainInstanceIdFromDeploymentIdentity,
  createDeploymentIdentityBytes,
  deploymentIdentityFromChainInstanceId,
  normalizeDeploymentIdentity,
} from "./identity.js";

describe("crypto deployment identity", () => {
  it("normalizes and rejects invalid or zero identities", () => {
    const value = `0x${"ab".repeat(32)}`;
    expect(normalizeDeploymentIdentity(value.toUpperCase())).toBe(value);
    expect(() => normalizeDeploymentIdentity(`0x${"0".repeat(64)}`)).toThrow(/non-zero/i);
    expect(() => normalizeDeploymentIdentity("0x1234")).toThrow(/invalid/i);
  });

  it("maps deployment identity to flchain ids and back", () => {
    const identity = createDeploymentIdentityBytes();
    const chainInstanceId = chainInstanceIdFromDeploymentIdentity(identity);
    assertValidChainInstanceId(chainInstanceId);
    expect(chainInstanceId).toMatch(/^flchain_[a-f0-9]{64}$/);
    expect(deploymentIdentityFromChainInstanceId(chainInstanceId)).toBe(identity);
  });

  it("creates distinct random deployment identities", () => {
    const first = createDeploymentIdentityBytes();
    const second = createDeploymentIdentityBytes();
    expect(first).not.toBe(second);
  });
});
