import { createHash, randomUUID } from "node:crypto";
import {
  insightsNarrativeResponseSchema,
  type InsightsNarrativeResponse,
  type InsightsProviderMode,
} from "@flowledger/shared";
import { z } from "zod";
import type { RedisClientLike } from "../../redis/client.js";
import { CONTEXT_SCHEMA_VERSION, PROMPT_TEMPLATE_VERSION } from "./facts.js";

const MAX_CACHED_PAYLOAD_BYTES = 131_072;
const DEFAULT_LOCK_LEASE_MS = 35_000;

const ACQUIRE_LOCK_SCRIPT = `
if redis.call("SET", KEYS[1], ARGV[1], "NX", "PX", ARGV[2]) then
  return 1
else
  return 0
end
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const cachedNarrativeEnvelopeSchema = z
  .object({
    narrative: insightsNarrativeResponseSchema,
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export interface CachedNarrativeResult {
  narrative: InsightsNarrativeResponse;
  expiresAt: string;
}

export interface StampedeLockLease {
  acquired: boolean;
  token: string | null;
  degraded: boolean;
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Redis cache timed out")), timeoutMs);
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

export class InsightsRedisCache {
  private readonly lockLeaseMs: number;

  constructor(
    private readonly redis: Pick<RedisClientLike, "get" | "set" | "del" | "eval">,
    private readonly ttlSeconds: number,
    private readonly operationTimeoutMs: number,
    lockLeaseMs = DEFAULT_LOCK_LEASE_MS,
  ) {
    this.lockLeaseMs = Math.max(5_000, Math.min(125_000, lockLeaseMs));
  }

  overviewKey(input: {
    merchantId: string;
    periodKey: string;
    contextFingerprint: string;
    providerMode: InsightsProviderMode;
    model: string | null;
    contextSchemaVersion?: string;
    promptTemplateVersion?: string;
  }): string {
    return [
      "flowledger",
      "insights",
      "v1",
      input.merchantId,
      input.periodKey,
      input.contextFingerprint,
      input.contextSchemaVersion ?? CONTEXT_SCHEMA_VERSION,
      input.promptTemplateVersion ?? PROMPT_TEMPLATE_VERSION,
      input.providerMode,
      input.model ?? "none",
    ].join(":");
  }

  questionKey(input: {
    merchantId: string;
    periodKey: string;
    contextFingerprint: string;
    providerMode: InsightsProviderMode;
    model: string | null;
    question: string;
    contextSchemaVersion?: string;
    promptTemplateVersion?: string;
  }): string {
    const normalizedQuestionDigest = createHash("sha256")
      .update(input.question.trim().replace(/\s+/gu, " ").toLowerCase())
      .digest("hex");
    return [
      "flowledger",
      "insights-ask",
      "v1",
      input.merchantId,
      input.periodKey,
      input.contextFingerprint,
      input.contextSchemaVersion ?? CONTEXT_SCHEMA_VERSION,
      input.promptTemplateVersion ?? PROMPT_TEMPLATE_VERSION,
      input.providerMode,
      input.model ?? "none",
      normalizedQuestionDigest,
    ].join(":");
  }

  async getNarrative(key: string): Promise<CachedNarrativeResult | null> {
    try {
      const raw = await withTimeout(this.redis.get(key), this.operationTimeoutMs);
      if (!raw || Buffer.byteLength(raw, "utf8") > MAX_CACHED_PAYLOAD_BYTES) {
        return null;
      }
      const parsed = cachedNarrativeEnvelopeSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return null;
      if (Date.parse(parsed.data.expiresAt) <= Date.now()) {
        return null;
      }
      return parsed.data;
    } catch {
      return null;
    }
  }

  async setNarrative(
    key: string,
    narrative: InsightsNarrativeResponse,
    ttlOverrideSeconds?: number,
  ): Promise<string> {
    const ttl = Math.max(10, Math.min(this.ttlSeconds, ttlOverrideSeconds ?? this.ttlSeconds));
    const expiresAt = new Date(Date.now() + ttl * 1_000).toISOString();
    const serialized = JSON.stringify({ narrative, expiresAt });
    if (Buffer.byteLength(serialized, "utf8") > MAX_CACHED_PAYLOAD_BYTES) {
      return expiresAt;
    }
    try {
      await withTimeout(
        this.redis.set(key, serialized, { PX: ttl * 1_000 }),
        this.operationTimeoutMs,
      );
    } catch {
      // Redis cache failures degrade safely to direct computation
    }
    return expiresAt;
  }

  async acquireStampedeLock(key: string, leaseOverrideMs?: number): Promise<StampedeLockLease> {
    const token = randomUUID();
    const leaseMs = Math.max(1_000, Math.min(125_000, leaseOverrideMs ?? this.lockLeaseMs));
    try {
      const lockKey = `${key}:lock`;
      const result = await withTimeout(
        this.redis.eval(ACQUIRE_LOCK_SCRIPT, {
          keys: [lockKey],
          arguments: [token, String(leaseMs)],
        }),
        this.operationTimeoutMs,
      );
      if (result === 1 || result === "1" || result === "OK") {
        return { acquired: true, token, degraded: false };
      }
      return { acquired: false, token: null, degraded: false };
    } catch {
      return { acquired: false, token: null, degraded: true };
    }
  }

  async releaseStampedeLock(key: string, token: string | null): Promise<boolean> {
    if (!token) return false;
    try {
      const released = await withTimeout(
        this.redis.eval(RELEASE_LOCK_SCRIPT, {
          keys: [`${key}:lock`],
          arguments: [token],
        }),
        this.operationTimeoutMs,
      );
      return released === 1;
    } catch {
      // Bounded lock TTL ensures expiration if Redis is momentarily unreachable.
      return false;
    }
  }
}
