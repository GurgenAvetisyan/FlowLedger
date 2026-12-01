import { describe, expect, it } from "vitest";
import {
  assertExactUsdTokenConversion,
  formatTokenAtomic,
  usdMinorToTokenAtomic,
} from "./money.js";

describe("crypto monetary conversion", () => {
  it("converts USD cents to six-decimal token atomic units exactly", () => {
    expect(usdMinorToTokenAtomic(2500n)).toBe(25_000_000n);
    expect(formatTokenAtomic(25_000_000n)).toBe("25.000000");
    expect(() => assertExactUsdTokenConversion(2500n, 25_000_000n)).not.toThrow();
    expect(() => assertExactUsdTokenConversion(2500n, 25_000_001n)).toThrow(/fixed USD conversion/);
  });
});
