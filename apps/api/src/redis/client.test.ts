import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../logger.js";
import { createRedis, type RedisClientLike } from "./client.js";

class FakeRedisClient implements RedisClientLike {
  isOpen = false;
  connectResult: Promise<unknown> = Promise.resolve();
  pingResult: Promise<unknown> = Promise.resolve("PONG");
  quitResult: Promise<unknown> = Promise.resolve();
  readonly disconnect = vi.fn(() => {
    this.isOpen = false;
  });
  readonly connect = vi.fn(async () => {
    await this.connectResult;
    this.isOpen = true;
  });
  readonly ping = vi.fn(() => this.pingResult);
  readonly quit = vi.fn(async () => {
    await this.quitResult;
    this.isOpen = false;
  });
  private readonly listeners = new Map<string, Array<(...arguments_: unknown[]) => void>>();

  on(event: string, listener: (...arguments_: unknown[]) => void): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  emit(event: string, ...arguments_: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...arguments_);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

function setup(client = new FakeRedisClient()) {
  let reconnectStrategy: ((retries: number) => number | Error) | undefined;
  const logger = createLogger("silent");
  const redis = createRedis("redis://user:secret@localhost:6379", {
    connectTimeoutMs: 25,
    pingTimeoutMs: 10,
    reconnectMaxAttempts: 3,
    reconnectBaseDelayMs: 10,
    reconnectMaxDelayMs: 25,
    logger,
    clientFactory: (strategy) => {
      reconnectStrategy = strategy;
      return client;
    },
  });
  return { client, logger, redis, getReconnectStrategy: () => reconnectStrategy };
}

describe("Redis lifecycle", () => {
  it("uses bounded exponential reconnect attempts", () => {
    const { getReconnectStrategy, redis } = setup();
    const strategy = getReconnectStrategy();

    expect(strategy?.(0)).toBe(10);
    expect(strategy?.(1)).toBe(20);
    expect(strategy?.(2)).toBe(25);
    expect(strategy?.(3)).toBeInstanceOf(Error);
    expect(redis.state).toBe("failed");
  });

  it("registers sanitized error handling and exposes state", async () => {
    const { client, logger, redis } = setup();
    const errorLog = vi.spyOn(logger, "error");

    client.emit("error", new Error("redis://user:secret@host"));
    await redis.connect();

    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: "Error" }),
      "Redis client error",
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("secret");
    expect(redis.state).toBe("ready");
  });

  it("shares concurrent connection attempts", async () => {
    const { client, redis } = setup();

    const first = redis.connect();
    const second = redis.connect();
    await Promise.all([first, second]);

    expect(first).toBe(second);
    expect(client.connect).toHaveBeenCalledOnce();
  });

  it("bounds unavailable connection attempts and disconnects", async () => {
    vi.useFakeTimers();
    const client = new FakeRedisClient();
    client.connectResult = new Promise(() => undefined);
    const { redis } = setup(client);

    const connection = redis.connect();
    const rejection = expect(connection).rejects.toThrow("Redis connection unavailable");
    await vi.advanceTimersByTimeAsync(25);

    await rejection;
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(redis.state).toBe("failed");
  });

  it("bounds ping operations", async () => {
    vi.useFakeTimers();
    const client = new FakeRedisClient();
    const { redis } = setup(client);
    await redis.connect();
    client.pingResult = new Promise(() => undefined);

    const check = redis.check();
    const rejection = expect(check).rejects.toThrow("Redis ping timed out");
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
  });

  it("reconnects after an unavailable readiness check and recovers", async () => {
    const { client, redis } = setup();

    await expect(redis.check()).rejects.toThrow("Redis unavailable");
    await vi.waitFor(() => expect(redis.state).toBe("ready"));
    await expect(redis.check()).resolves.toBeUndefined();

    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.ping).toHaveBeenCalledOnce();
  });

  it("closes idempotently", async () => {
    const { client, redis } = setup();
    await redis.connect();

    const first = redis.close();
    const second = redis.close();
    await Promise.all([first, second]);

    expect(first).toBe(second);
    expect(client.quit).toHaveBeenCalledOnce();
    expect(redis.state).toBe("closed");
  });
});
