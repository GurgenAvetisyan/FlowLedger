import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_WORKER_HEALTH_MAX_AGE_MS = 30_000;

export interface WorkerHealthSnapshot {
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
