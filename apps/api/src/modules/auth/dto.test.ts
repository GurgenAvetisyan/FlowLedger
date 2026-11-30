import { describe, expect, it } from "vitest";
import { toMembership } from "./dto.js";

describe("authentication DTOs", () => {
  it("does not expose internal merchant fields returned by Drizzle", () => {
    const merchant = {
      id: "48aab92e-b61b-4a56-8891-718e840e81ab",
      name: "Example Merchant",
      slug: "example-merchant",
      defaultCurrency: "USD",
      status: "active" as const,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    };

    expect(
      toMembership({
        merchant,
        role: "owner",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    ).toEqual({
      merchant: {
        id: merchant.id,
        name: merchant.name,
        slug: merchant.slug,
        defaultCurrency: merchant.defaultCurrency,
        status: merchant.status,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      role: "owner",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });
});
