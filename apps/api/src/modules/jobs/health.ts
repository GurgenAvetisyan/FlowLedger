import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Redis } from "ioredis";

export const DEFAULT_WORKER_HEALTH_MAX_AGE_MS = 30_000;
export const WORKER_HEALTH_REDIS_KEY = "flowledger:worker:health";
export const WORKER_HEARTBEATS_REDIS_HASH = "flowledger:worker:heartbeats";
export const WORKER_HEALTH_REDIS_TTL_SECONDS = 300;

export interface WorkerHealthSnapshot {
  workerId?: string;
  status: "starting" | "ready" | "draining" | "stopped";
  startedAt: string;
  updatedAt: string;
  pid: number;
  lastSuccessfulSweepAt: string | null;
  queue: {
    waiting: number;
    active: number;
    failed: number;
    delayed: number;
  } | null;
  error?: string;
}

export function workerHealthFilePath(): string {
  if (process.env.WORKER_HEALTH_FILE && process.env.WORKER_HEALTH_FILE.trim().length > 0) {
    return process.env.WORKER_HEALTH_FILE.trim();
  }
  // Prefer a process-writable path for containers running as a non-root user.
  return path.join("/tmp", "flowledger", "worker-health.json");
}

export async function writeWorkerHealth(
  snapshot: WorkerHealthSnapshot,
  filePath = workerHealthFilePath(),
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(snapshot)}\n`, "utf8");
}

export async function readWorkerHealth(
  filePath = workerHealthFilePath(),
): Promise<WorkerHealthSnapshot | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as WorkerHealthSnapshot;
  } catch {
    return null;
  }
}

export function isWorkerHealthFresh(
  snapshot: WorkerHealthSnapshot | null,
  now = Date.now(),
  maxAgeMs = DEFAULT_WORKER_HEALTH_MAX_AGE_MS,
): boolean {
  if (!snapshot) return false;
  if (snapshot.status !== "ready" && snapshot.status !== "draining") return false;
  const updatedAt = Date.parse(snapshot.updatedAt);
  if (!Number.isFinite(updatedAt)) return false;
  if (now - updatedAt > maxAgeMs) return false;
  if (!Number.isInteger(snapshot.pid) || snapshot.pid <= 0) return false;
  try {
    process.kill(snapshot.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function publishWorkerHealthToRedis(
  redis: Pick<Redis, "set"> & Partial<Pick<Redis, "hset" | "expire">>,
  snapshot: WorkerHealthSnapshot,
  ttlSeconds = WORKER_HEALTH_REDIS_TTL_SECONDS,
): Promise<void> {
  const serialized = JSON.stringify(snapshot);
  await redis.set(WORKER_HEALTH_REDIS_KEY, serialized, "EX", ttlSeconds);
  const instanceId = snapshot.workerId ?? `pid-${snapshot.pid}`;
  if (typeof redis.hset === "function") {
    await redis.hset(WORKER_HEARTBEATS_REDIS_HASH, instanceId, serialized);
    if (typeof redis.expire === "function") {
      await redis.expire(WORKER_HEARTBEATS_REDIS_HASH, ttlSeconds);
    }
  }
}

export async function readWorkerHealthFromRedis(
  redis: Pick<Redis, "get">,
): Promise<WorkerHealthSnapshot | null> {
  try {
    const raw = await redis.get(WORKER_HEALTH_REDIS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WorkerHealthSnapshot;
    if (!parsed || typeof parsed !== "object" || typeof parsed.updatedAt !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function readAllWorkerHeartbeatsFromRedis(
  redis: Pick<Redis, "get"> & Partial<Pick<Redis, "hgetall">>,
  now = Date.now(),
  retentionMs = WORKER_HEALTH_REDIS_TTL_SECONDS * 1_000,
): Promise<WorkerHealthSnapshot[]> {
  try {
    if (typeof redis.hgetall === "function") {
      const entries = await redis.hgetall(WORKER_HEARTBEATS_REDIS_HASH);
      if (entries && Object.keys(entries).length > 0) {
        const snapshots: WorkerHealthSnapshot[] = [];
        for (const [workerId, raw] of Object.entries(entries)) {
          try {
            const parsed = JSON.parse(raw) as WorkerHealthSnapshot;
            if (!parsed || typeof parsed !== "object" || typeof parsed.updatedAt !== "string") {
              continue;
            }
            const updatedMs = Date.parse(parsed.updatedAt);
            if (Number.isFinite(updatedMs) && now - updatedMs > retentionMs) {
              continue;
            }
            snapshots.push({ ...parsed, workerId: parsed.workerId ?? workerId });
          } catch {
            continue;
          }
        }
        if (snapshots.length > 0) {
          return snapshots;
        }
      }
    }
    const single = await readWorkerHealthFromRedis(redis);
    return single ? [single] : [];
  } catch {
    return [];
  }
}

export function isRemoteWorkerHeartbeatFresh(
  snapshot: WorkerHealthSnapshot | null,
  now = Date.now(),
  maxAgeMs = DEFAULT_WORKER_HEALTH_MAX_AGE_MS,
): { fresh: boolean; ageMs: number | null } {
  if (!snapshot) return { fresh: false, ageMs: null };
  const updatedAt = Date.parse(snapshot.updatedAt);
  if (!Number.isFinite(updatedAt)) return { fresh: false, ageMs: null };
  const ageMs = Math.max(0, now - updatedAt);
  const fresh =
    (snapshot.status === "ready" || snapshot.status === "draining") && ageMs <= maxAgeMs;
  return { fresh, ageMs };
}
