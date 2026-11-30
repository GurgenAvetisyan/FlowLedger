import session from "express-session";
import { describe, expect, it, vi } from "vitest";
import { BoundedRedisSessionStore, type SessionRedis } from "./session-store.js";

function redis(overrides: Partial<SessionRedis> = {}): SessionRedis {
  return {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1),
    pExpire: vi.fn().mockResolvedValue(1),
    ...overrides,
  };
}

describe("bounded Redis session store", () => {
  it("aligns Redis TTL with cookie and revokes sessions", async () => {
    const client = redis();
    const store = new BoundedRedisSessionStore(client, "test:", 60_000, 100);
    const value = { cookie: new session.Cookie({ maxAge: 12_345 }), userId: "user" };
    await new Promise<void>((resolve, reject) =>
      store.set("sid", value, (error) => (error ? reject(error) : resolve())),
    );
    expect(client.set).toHaveBeenCalledWith("test:sid", expect.any(String), {
      PX: expect.any(Number),
    });
    const call = vi.mocked(client.set).mock.calls[0];
    expect(call?.[2].PX).toBeGreaterThan(12_000);
    expect(call?.[2].PX).toBeLessThanOrEqual(12_345);
    await new Promise<void>((resolve, reject) =>
      store.destroy("sid", (error) => (error ? reject(error) : resolve())),
    );
    expect(client.del).toHaveBeenCalledWith("test:sid");
  });

  it("fails closed when Redis does not answer", async () => {
    const store = new BoundedRedisSessionStore(
      redis({ get: vi.fn(() => new Promise(() => undefined)) }),
      "test:",
      60_000,
      5,
    );
    await expect(
      new Promise((resolve, reject) =>
        store.get("sid", (error, value) => (error ? reject(error) : resolve(value))),
      ),
    ).rejects.toThrow("Session store unavailable");
  });
});
