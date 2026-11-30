import { describe, expect, it, vi } from "vitest";
import { LoginRateLimiter, type RateLimitRedis } from "./rate-limit.js";

describe("distributed login rate limiting", () => {
  it("uses opaque IP and account keys", async () => {
    const evalCommand = vi.fn<RateLimitRedis["eval"]>().mockResolvedValue([1, 1]);
    const limiter = new LoginRateLimiter({ eval: evalCommand }, "secret", 60_000, 5, 100);
    await limiter.consume("203.0.113.1", "owner@example.com");
    const call = evalCommand.mock.calls[0];
    expect(call).toBeDefined();
    expect(JSON.stringify(call)).not.toContain("203.0.113.1");
    expect(JSON.stringify(call)).not.toContain("owner@example.com");
  });

  it("rejects exceeded limits and Redis failure closed", async () => {
    const exceeded = new LoginRateLimiter(
      { eval: vi.fn<RateLimitRedis["eval"]>().mockResolvedValue([6, 1]) },
      "secret",
      60_000,
      5,
      100,
    );
    await expect(exceeded.consume("ip", "account")).rejects.toMatchObject({ status: 429 });

    const unavailable = new LoginRateLimiter(
      { eval: vi.fn<RateLimitRedis["eval"]>().mockRejectedValue(new Error("down")) },
      "secret",
      60_000,
      5,
      100,
    );
    await expect(unavailable.consume("ip", "account")).rejects.toMatchObject({ status: 503 });
  });
});
