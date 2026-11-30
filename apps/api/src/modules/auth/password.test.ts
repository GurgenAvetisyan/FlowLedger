import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "./password.js";

describe("password hashing", () => {
  it("uses Argon2id and verifies the exact password", async () => {
    const encoded = await hashPassword("correct horse battery staple");
    expect(encoded).toContain("$argon2id$");
    await expect(verifyPassword(encoded, "correct horse battery staple")).resolves.toBe(true);
    await expect(verifyPassword(encoded, "wrong password value")).resolves.toBe(false);
  });

  it("performs a dummy verification for unknown users", async () => {
    await expect(verifyPassword(undefined, "unregistered password")).resolves.toBe(false);
  });
});
