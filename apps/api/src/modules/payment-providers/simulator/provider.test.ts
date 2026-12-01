import { describe, expect, it } from "vitest";
import { simulatedFeeMinor } from "./provider.js";

describe("LocalPaymentSimulator helpers", () => {
  it("computes deterministic fictional fees", () => {
    expect(simulatedFeeMinor(2_500n)).toBe(30n + (2_500n * 29n) / 1_000n);
    expect(simulatedFeeMinor(10n)).toBe(10n);
  });
});
