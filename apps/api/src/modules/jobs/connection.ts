import { URL } from "node:url";
import { Redis, type RedisOptions } from "ioredis";

export interface BullMqConnectionOptions {
  connectTimeoutMs: number;
  maxRetriesPerRequest: number | null;
  enableOfflineQueue?: boolean;
}

export function parseRedisUrl(redisUrl: string): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: RedisOptions["tls"];
} {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, "");
  const db = dbPath.length > 0 ? Number(dbPath) : undefined;
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isInteger(db) ? db : undefined,
    tls: parsed.protocol === "rediss:" ? {} : undefined,
  };
}

/** Dedicated BullMQ connection options. Do not share the session-store Redis client. */
export function createBullMqConnection(redisUrl: string, options: BullMqConnectionOptions): Redis {
  const endpoint = parseRedisUrl(redisUrl);
  return new Redis({
    ...endpoint,
    maxRetriesPerRequest: options.maxRetriesPerRequest,
    enableOfflineQueue: options.enableOfflineQueue ?? false,
    connectTimeout: options.connectTimeoutMs,
    lazyConnect: true,
  });
}
