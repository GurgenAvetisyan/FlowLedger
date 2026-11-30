import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "./logger.js";
import { createRuntime } from "./runtime.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("API runtime", () => {
  it("starts the HTTP listener while Redis connect remains unavailable", async () => {
    const connect = vi.fn(() => new Promise<never>(() => undefined));
    const runtime = createRuntime({
      app: express(),
      port: 0,
      shutdownTimeoutMs: 50,
      logger: createLogger("silent"),
      database: { close: vi.fn().mockResolvedValue(undefined) },
      redis: { connect, close: vi.fn().mockResolvedValue(undefined) },
    });

    await runtime.start();

    expect(runtime.server.listening).toBe(true);
    expect(connect).toHaveBeenCalledOnce();
    await runtime.shutdown();
  });

  it("performs idempotent graceful shutdown", async () => {
    const databaseClose = vi.fn().mockResolvedValue(undefined);
    const redisClose = vi.fn().mockResolvedValue(undefined);
    const runtime = createRuntime({
      app: express(),
      port: 0,
      shutdownTimeoutMs: 50,
      logger: createLogger("silent"),
      database: { close: databaseClose },
      redis: { connect: vi.fn().mockResolvedValue(undefined), close: redisClose },
    });
    await runtime.start();

    const first = runtime.shutdown("test");
    const second = runtime.shutdown("duplicate");
    await Promise.all([first, second]);

    expect(first).toBe(second);
    expect(databaseClose).toHaveBeenCalledOnce();
    expect(redisClose).toHaveBeenCalledOnce();
    expect(runtime.server.listening).toBe(false);
  });

  it("bounds shutdown when infrastructure close hangs", async () => {
    vi.useFakeTimers();
    const logger = createLogger("silent");
    const errorLog = vi.spyOn(logger, "error");
    const runtime = createRuntime({
      app: express(),
      port: 0,
      shutdownTimeoutMs: 20,
      logger,
      database: { close: vi.fn(() => new Promise<never>(() => undefined)) },
      redis: {
        connect: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      },
    });
    await runtime.start();

    const shutdown = runtime.shutdown();
    const rejection = expect(shutdown).rejects.toThrow("Runtime shutdown deadline exceeded");
    await vi.advanceTimersByTimeAsync(20);
    await rejection;

    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: "Error" }),
      "Runtime shutdown deadline exceeded",
    );
    expect(runtime.server.listening).toBe(false);
  });
});
