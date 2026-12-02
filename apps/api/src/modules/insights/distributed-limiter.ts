import { randomUUID } from "node:crypto";
import type { RedisClientLike } from "../../redis/client.js";
import type { ProviderConcurrencyLimiter } from "./providers/types.js";

const ACQUIRE_SLOT_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local expiresAt = tonumber(ARGV[2])
local maxConcurrent = tonumber(ARGV[3])
local ownerToken = ARGV[4]
local keyTtlMs = tonumber(ARGV[5])
redis.call("ZREMRANGEBYSCORE", key, "-inf", now)
local active = redis.call("ZCARD", key)
if active >= maxConcurrent then
  return 0
end
redis.call("ZADD", key, expiresAt, ownerToken)
redis.call("PEXPIRE", key, keyTtlMs)
return 1
`;

const RELEASE_SLOT_SCRIPT = `
return redis.call("ZREM", KEYS[1], ARGV[1])
`;

export class DistributedLimiterUnavailableError extends Error {
  constructor(message = "Distributed concurrency limiter unavailable") {
    super(message);
    this.name = "DistributedLimiterUnavailableError";
  }
}

export class ConcurrencyLimitExceededError extends Error {
  constructor(message = "Provider concurrency limit reached") {
    super(message);
    this.name = "ConcurrencyLimitExceededError";
  }
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DistributedLimiterUnavailableError("Redis concurrency operation timed out")),
      timeoutMs,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Operation aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Operation aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DistributedConcurrencyLimiterOptions {
  redis: Pick<RedisClientLike, "eval">;
  key: string;
  maxConcurrent: number;
  leaseMs: number;
  operationTimeoutMs?: number;
  acquireTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
}

/**
 * Redis-backed distributed concurrency semaphore using a sorted set of owner-scoped lease
 * expirations. Each caller acquires a unique owner token and can only release its own token.
 * When Redis is unreachable or times out, acquisition fails conservatively rather than allowing
 * uncontrolled multi-instance provider fan-out.
 */
export class DistributedConcurrencyLimiter implements ProviderConcurrencyLimiter {
  private readonly operationTimeoutMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: DistributedConcurrencyLimiterOptions) {
    this.operationTimeoutMs = options.operationTimeoutMs ?? 500;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 3_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
    this.now = options.now ?? (() => Date.now());
  }

  async tryAcquire(ownerToken: string): Promise<boolean> {
    const nowMs = this.now();
    const expiresAt = nowMs + this.options.leaseMs;
    const keyTtlMs = this.options.leaseMs + 5_000;
    try {
      const acquired = await withTimeout(
        this.options.redis.eval(ACQUIRE_SLOT_SCRIPT, {
          keys: [this.options.key],
          arguments: [
            String(nowMs),
            String(expiresAt),
            String(this.options.maxConcurrent),
            ownerToken,
            String(keyTtlMs),
          ],
        }),
        this.operationTimeoutMs,
      );
      if (acquired !== 1 && acquired !== 0) {
        throw new DistributedLimiterUnavailableError("Unexpected Redis limiter response");
      }
      return acquired === 1;
    } catch (error) {
      if (error instanceof DistributedLimiterUnavailableError) throw error;
      throw new DistributedLimiterUnavailableError("Distributed concurrency limiter unavailable");
    }
  }

  async release(ownerToken: string): Promise<boolean> {
    try {
      const removed = await withTimeout(
        this.options.redis.eval(RELEASE_SLOT_SCRIPT, {
          keys: [this.options.key],
          arguments: [ownerToken],
        }),
        this.operationTimeoutMs,
      );
      return removed === 1;
    } catch {
      // Bounded lease expires automatically if Redis is momentarily unreachable on release.
      return false;
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException("Operation aborted", "AbortError");
    }
    const ownerToken = randomUUID();
    const deadline = this.now() + this.acquireTimeoutMs;
    let acquired = false;

    while (!acquired) {
      if (signal?.aborted) {
        throw new DOMException("Operation aborted", "AbortError");
      }
      acquired = await this.tryAcquire(ownerToken);
      if (acquired) break;
      if (this.now() >= deadline) {
        throw new ConcurrencyLimitExceededError();
      }
      await waitAbortable(this.pollIntervalMs, signal);
    }

    try {
      return await fn();
    } finally {
      await this.release(ownerToken);
    }
  }
}

export class CompositeConcurrencyLimiter implements ProviderConcurrencyLimiter {
  constructor(
    private readonly local: ProviderConcurrencyLimiter,
    private readonly distributed: ProviderConcurrencyLimiter,
  ) {}

  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.local.run(() => this.distributed.run(fn, signal), signal);
  }
}
