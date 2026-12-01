import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isWorkerHealthFresh,
  readWorkerHealth,
  writeWorkerHealth,
  type WorkerHealthSnapshot,
} from "./health.js";

function snapshot(overrides: Partial<WorkerHealthSnapshot> = {}): WorkerHealthSnapshot {
  return {
    status: "ready",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pid: process.pid,
    lastSuccessfulSweepAt: null,
    queue: { waiting: 0, active: 0, failed: 0, delayed: 0 },
    ...overrides,
  };
}

describe("worker health freshness", () => {
  it("accepts a recent ready snapshot for the live process", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "flowledger-health-"));
    const filePath = path.join(directory, "worker-health.json");
    await writeWorkerHealth(snapshot(), filePath);
    const health = await readWorkerHealth(filePath);
    expect(isWorkerHealthFresh(health)).toBe(true);
  });

  it("rejects stale ready contents and dead process ids", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "flowledger-health-"));
    const filePath = path.join(directory, "worker-health.json");
    const stale = snapshot({
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await writeFile(filePath, `${JSON.stringify(stale)}\n`, "utf8");
    expect(isWorkerHealthFresh(await readWorkerHealth(filePath))).toBe(false);

    const deadPid = snapshot({ pid: 2_147_483_647 });
    expect(isWorkerHealthFresh(deadPid)).toBe(false);
    expect(isWorkerHealthFresh(snapshot({ status: "stopped" }))).toBe(false);
  });
});
