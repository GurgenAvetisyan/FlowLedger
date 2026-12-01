import { describe, expect, it, vi } from "vitest";
import type { RateLimitRedis } from "../auth/rate-limit.js";
import { CheckoutRateLimiter } from "./rate-limit.js";

describe("public checkout rate limiting", () => {
  it("uses opaque keys for client addresses and public tokens", async () => {
    const evaluate = vi.fn<RateLimitRedis["eval"]>().mockResolvedValue([1, 1]);
    const limiter = new CheckoutRateLimiter({ eval: evaluate }, "secret", 60_000, 20, 100);

    await limiter.consume("link", "203.0.113.8", "public-token");

    const call = evaluate.mock.calls[0];
    expect(call).toBeDefined();
    expect(JSON.stringify(call)).not.toContain("203.0.113.8");
    expect(JSON.stringify(call)).not.toContain("public-token");
  });

  it("rejects exceeded limits and fails closed when Redis is unavailable", async () => {
    const exceeded = new CheckoutRateLimiter(
      { eval: vi.fn<RateLimitRedis["eval"]>().mockResolvedValue([21, 1]) },
      "secret",
      60_000,
      20,
      100,
    );
    await expect(exceeded.consume("checkout", "ip", "token")).rejects.toMatchObject({
      status: 429,
    });

    const unavailable = new CheckoutRateLimiter(
      { eval: vi.fn<RateLimitRedis["eval"]>().mockRejectedValue(new Error("down")) },
      "secret",
      60_000,
      20,
      100,
    );
    await expect(unavailable.consume("link", "ip", "token")).rejects.toMatchObject({
      status: 503,
    });
  });
});
