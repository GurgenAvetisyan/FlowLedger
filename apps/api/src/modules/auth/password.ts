import { hash, verify } from "@node-rs/argon2";

// OWASP's minimum Argon2id profile: 19 MiB, 2 iterations, one lane.
export const argon2Options = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

const dummyHash = hash("not-a-real-password-value", argon2Options);

export function hashPassword(password: string): Promise<string> {
  return hash(password, argon2Options);
}

export async function verifyPassword(passwordHash: string | undefined, password: string) {
  const hashToVerify = passwordHash ?? (await dummyHash);
  try {
    const valid = await verify(hashToVerify, password, argon2Options);
    return passwordHash !== undefined && valid;
  } catch {
    return false;
  }
}
