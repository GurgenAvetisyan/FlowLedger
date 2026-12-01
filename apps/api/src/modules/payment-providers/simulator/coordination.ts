export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
  take(key: string): Promise<string | null>;
}

export interface SignedSimulatorEventRecord {
  payloadBase64: string;
  signature: string;
  eventId: string;
}

const FORCE_FAIL_PREFIX = "flowledger:simulator:force-fail:";
const LAST_EVENT_PREFIX = "flowledger:simulator:last-event:";
const DEFAULT_TTL_MS = 60 * 60 * 1_000;

export class SimulatorCoordinationStore {
  constructor(
    private readonly store: KeyValueStore,
    private readonly ttlMs = DEFAULT_TTL_MS,
  ) {}

  async setForceCreateFailure(merchantId: string): Promise<void> {
    await this.store.set(`${FORCE_FAIL_PREFIX}${merchantId}`, "1", this.ttlMs);
  }

  async consumeForceCreateFailure(merchantId: string): Promise<boolean> {
    const value = await this.store.take(`${FORCE_FAIL_PREFIX}${merchantId}`);
    return value === "1";
  }

  async saveLastSignedEvent(
    providerSessionId: string,
    record: SignedSimulatorEventRecord,
  ): Promise<void> {
    await this.store.set(
      `${LAST_EVENT_PREFIX}${providerSessionId}`,
      JSON.stringify(record),
      this.ttlMs,
    );
  }

  async getLastSignedEvent(providerSessionId: string): Promise<SignedSimulatorEventRecord | null> {
    const raw = await this.store.get(`${LAST_EVENT_PREFIX}${providerSessionId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<SignedSimulatorEventRecord>;
      if (
        typeof parsed.payloadBase64 !== "string" ||
        typeof parsed.signature !== "string" ||
        typeof parsed.eventId !== "string"
      ) {
        return null;
      }
      return {
        payloadBase64: parsed.payloadBase64,
        signature: parsed.signature,
        eventId: parsed.eventId,
      };
    } catch {
      return null;
    }
  }
}

export function createNodeRedisKeyValueStore(client: {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
}): KeyValueStore {
  return {
    get: (key) => client.get(key),
    set: async (key, value, ttlMs) => {
      await client.set(key, value, { PX: ttlMs });
    },
    del: async (key) => {
      await client.del(key);
    },
    take: async (key) => {
      const value = await client.get(key);
      if (value !== null) await client.del(key);
      return value;
    },
  };
}

export function createIORedisKeyValueStore(client: {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "PX", ttl: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  getdel?(key: string): Promise<string | null>;
}): KeyValueStore {
  return {
    get: (key) => client.get(key),
    set: async (key, value, ttlMs) => {
      await client.set(key, value, "PX", ttlMs);
    },
    del: async (key) => {
      await client.del(key);
    },
    take: async (key) => {
      if (client.getdel) return client.getdel(key);
      const value = await client.get(key);
      if (value !== null) await client.del(key);
      return value;
    },
  };
}
