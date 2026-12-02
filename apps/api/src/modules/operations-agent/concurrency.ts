import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

const ACQUIRE_LEASE_SCRIPT = `
local key = KEYS[1]
local member = ARGV[1]
local now = tonumber(ARGV[2])
local expiry = tonumber(ARGV[3])
local limit = tonumber(ARGV[4])
local ttlMs = tonumber(ARGV[5])

redis.call("ZREMRANGEBYSCORE", key, "-inf", now)
local current = redis.call("ZCARD", key)
if current >= limit then
  return 0
end
redis.call("ZADD", key, expiry, member)
redis.call("PEXPIRE", key, ttlMs)
return 1
`;

const RENEW_LEASE_SCRIPT = `
local key = KEYS[1]
local member = ARGV[1]
local now = tonumber(ARGV[2])
local expiry = tonumber(ARGV[3])
local ttlMs = tonumber(ARGV[4])

redis.call("ZREMRANGEBYSCORE", key, "-inf", now)
local existing = redis.call("ZSCORE", key, member)
if not existing then
  return 0
end
redis.call("ZADD", key, expiry, member)
redis.call("PEXPIRE", key, ttlMs)
return 1
`;

const RELEASE_LEASE_SCRIPT = `
local key = KEYS[1]
local member = ARGV[1]
return redis.call("ZREM", key, member)
`;

export interface ConcurrencyLease {
  readonly token: string;
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

export class OperationsConcurrencyError extends Error {
  constructor(
    readonly code:
      | "global_concurrency_limit"
      | "operator_concurrency_limit"
      | "shared_provider_concurrency_limit"
      | "limiter_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "OperationsConcurrencyError";
  }
}

export interface OperationsConcurrencyConfig {
  globalLimit: number;
  operatorLimit: number;
  leaseTtlMs: number;
  redisTimeoutMs: number;
  keyPrefix?: string;
  sharedProviderKey?: string;
  sharedProviderLimit?: number;
}

/**
 * Owner-safe distributed Redis concurrency limiter for Operations Agent investigations.
 * Enforces global, per-operator, and optional shared AI provider concurrency caps, supports
 * owner-verified lease renewal, and fails closed whenever Redis is unavailable.
 */
export class DistributedOperationsConcurrencyLimiter {
  private readonly keyPrefix: string;

  constructor(
    private readonly redis: Pick<Redis, "eval">,
    private readonly config: OperationsConcurrencyConfig,
  ) {
    this.keyPrefix = config.keyPrefix ?? "flowledger:ops:concurrency";
  }

  private async evalBounded(script: string, keys: string[], args: string[]): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.redis.eval(script, keys.length, ...keys, ...args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("REDIS_LIMITER_TIMEOUT")),
            this.config.redisTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async acquire(operatorUserId: string): Promise<ConcurrencyLease> {
    const token = `lease_${randomUUID()}`;
    const now = Date.now();
    const expiry = now + this.config.leaseTtlMs;
    const ttlMs = this.config.leaseTtlMs + 5_000;
    const globalKey = `${this.keyPrefix}:global`;
    const operatorKey = `${this.keyPrefix}:op:${operatorUserId}`;
    const sharedKey =
      this.config.sharedProviderKey && (this.config.sharedProviderLimit ?? 0) > 0
        ? this.config.sharedProviderKey
        : null;

    const acquiredKeys: string[] = [];
    const rollback = async () => {
      await Promise.all(
        acquiredKeys.map((key) =>
          this.evalBounded(RELEASE_LEASE_SCRIPT, [key], [token]).catch(() => undefined),
        ),
      );
    };

    try {
      const globalResult = Number(
        await this.evalBounded(
          ACQUIRE_LEASE_SCRIPT,
          [globalKey],
          [token, String(now), String(expiry), String(this.config.globalLimit), String(ttlMs)],
        ),
      );
      if (globalResult !== 1) {
        throw new OperationsConcurrencyError(
          "global_concurrency_limit",
          "Global concurrent investigation capacity is full.",
        );
      }
      acquiredKeys.push(globalKey);

      const opResult = Number(
        await this.evalBounded(
          ACQUIRE_LEASE_SCRIPT,
          [operatorKey],
          [token, String(now), String(expiry), String(this.config.operatorLimit), String(ttlMs)],
        ),
      );
      if (opResult !== 1) {
        await rollback();
        throw new OperationsConcurrencyError(
          "operator_concurrency_limit",
          "Operator already has an active investigation in progress.",
        );
      }
      acquiredKeys.push(operatorKey);

      if (sharedKey && this.config.sharedProviderLimit) {
        const sharedResult = Number(
          await this.evalBounded(
            ACQUIRE_LEASE_SCRIPT,
            [sharedKey],
            [
              token,
              String(now),
              String(expiry),
              String(this.config.sharedProviderLimit),
              String(ttlMs),
            ],
          ),
        );
        if (sharedResult !== 1) {
          await rollback();
          throw new OperationsConcurrencyError(
            "shared_provider_concurrency_limit",
            "Shared AI provider concurrency capacity is currently full.",
          );
        }
        acquiredKeys.push(sharedKey);
      }
    } catch (error) {
      if (error instanceof OperationsConcurrencyError) throw error;
      await rollback();
      throw new OperationsConcurrencyError(
        "limiter_unavailable",
        "Distributed concurrency limiter is unavailable; failing closed.",
      );
    }

    let released = false;
    return {
      token,
      renew: async () => {
        if (released) return false;
        const renewNow = Date.now();
        const renewExpiry = renewNow + this.config.leaseTtlMs;
        const renewTtl = this.config.leaseTtlMs + 5_000;
        try {
          const results = await Promise.all(
            acquiredKeys.map((key) =>
              this.evalBounded(
                RENEW_LEASE_SCRIPT,
                [key],
                [token, String(renewNow), String(renewExpiry), String(renewTtl)],
              ),
            ),
          );
          return results.every((r) => Number(r) === 1);
        } catch {
          return false;
        }
      },
      release: async () => {
        if (released) return;
        released = true;
        await rollback();
      },
    };
  }
}
