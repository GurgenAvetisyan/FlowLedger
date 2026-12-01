import { describe, expect, it } from "vitest";
import { SimulatorCoordinationStore, type KeyValueStore } from "./coordination.js";

function memoryStore(): KeyValueStore {
  const values = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key) {
      const entry = values.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        values.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, ttlMs) {
      values.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    async del(key) {
      values.delete(key);
    },
    async take(key) {
      const value = await this.get(key);
      if (value !== null) values.delete(key);
      return value;
    },
  };
}

describe("SimulatorCoordinationStore", () => {
  it("stores force-fail flags and last signed events with TTL semantics", async () => {
    const store = new SimulatorCoordinationStore(memoryStore(), 60_000);
    await store.setForceCreateFailure("merchant-1");
    expect(await store.consumeForceCreateFailure("merchant-1")).toBe(true);
    expect(await store.consumeForceCreateFailure("merchant-1")).toBe(false);

    await store.saveLastSignedEvent("cs_sim_abc", {
      payloadBase64: Buffer.from('{"id":"evt"}').toString("base64"),
      signature: "t=1,v1=abc",
      eventId: "evt_sim_1",
    });
    const previous = await store.getLastSignedEvent("cs_sim_abc");
    expect(previous?.eventId).toBe("evt_sim_1");
  });
});
