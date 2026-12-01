/** USD minor units (cents) → Mock USDC atomic units (6 decimals) at a fictional 1:1 mapping. */
export const USD_MINOR_TO_TOKEN_ATOMIC = 10_000n;

export function usdMinorToTokenAtomic(usdMinorUnits: bigint): bigint {
  if (usdMinorUnits <= 0n) {
    throw new Error("USD amount must be positive");
  }
  return usdMinorUnits * USD_MINOR_TO_TOKEN_ATOMIC;
}

export function assertExactUsdTokenConversion(usdMinorUnits: bigint, tokenAtomic: bigint): void {
  if (usdMinorToTokenAtomic(usdMinorUnits) !== tokenAtomic) {
    throw new Error("Token atomic units do not match the fixed USD conversion");
  }
}

export function formatTokenAtomic(amount: bigint, decimals = 6): string {
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${fraction}`;
}
