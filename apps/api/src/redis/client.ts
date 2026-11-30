import type { Logger } from "pino";
import { createClient } from "redis";
import { logSanitizedError } from "../logger.js";

export type RedisState =
  | "disconnected"
  | "connecting"
  | "reconnecting"
  | "ready"
  | "closing"
  | "closed"
  | "failed";

export interface RedisClientLike {
  readonly isOpen: boolean;
  connect(): Promise<unknown>;
  ping(): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void | Promise<unknown>;
  on(event: string, listener: (...arguments_: unknown[]) => void): this;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  pExpire(key: string, milliseconds: number): Promise<unknown>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export interface RedisOptions {
  connectTimeoutMs: number;
  pingTimeoutMs: number;
  reconnectMaxAttempts: number;
  reconnectBaseDelayMs: number;
  reconnectMaxDelayMs: number;
  logger: Logger;
  clientFactory?: (reconnectStrategy: (retries: number) => number | Error) => RedisClientLike;
}

function bounded<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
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

export function createRedis(redisUrl: string, options: RedisOptions) {
  let state: RedisState = "disconnected";
  let connectPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  const isClosing = (): boolean => state === "closing" || state === "closed";

  const reconnectStrategy = (retries: number): number | Error => {
    if (retries >= options.reconnectMaxAttempts) {
      state = "failed";
      return new Error("Redis reconnect attempts exhausted");
    }

    state = "reconnecting";
    return Math.min(options.reconnectBaseDelayMs * 2 ** retries, options.reconnectMaxDelayMs);
  };

  const client =
    options.clientFactory?.(reconnectStrategy) ??
    (createClient({
      url: redisUrl,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: options.connectTimeoutMs,
        reconnectStrategy,
      },
    }) as RedisClientLike);

  client.on("error", (error: unknown) => {
    logSanitizedError(options.logger, "Redis client error", error, { state });
  });
  client.on("ready", () => {
    if (state !== "closing" && state !== "closed") state = "ready";
  });
  client.on("reconnecting", () => {
    if (state !== "closing" && state !== "closed") state = "reconnecting";
  });
  client.on("end", () => {
    if (state !== "closing" && state !== "closed") state = "disconnected";
  });

  const connect = (): Promise<void> => {
    if (state === "ready") return Promise.resolve();
    if (connectPromise) return connectPromise;
    if (state === "closing" || state === "closed") {
      return Promise.reject(new Error("Redis client is closed"));
    }

    state = "connecting";
    connectPromise = (async () => {
      try {
        await bounded(client.connect(), options.connectTimeoutMs, "Redis connect timed out");
        if (!isClosing()) state = "ready";
      } catch (error) {
        await Promise.resolve(client.disconnect()).catch(() => undefined);
        if (!isClosing()) state = "failed";
        logSanitizedError(options.logger, "Redis connection unavailable", error);
        throw new Error("Redis connection unavailable", { cause: error });
      } finally {
        connectPromise = undefined;
      }
    })();
    return connectPromise;
  };

  const requestReconnect = (): void => {
    if (isClosing() || connectPromise || client.isOpen) return;
    void connect().catch(() => undefined);
  };

  const check = async (): Promise<void> => {
    if (state !== "ready" || !client.isOpen) {
      requestReconnect();
      throw new Error("Redis unavailable");
    }

    try {
      await bounded(client.ping(), options.pingTimeoutMs, "Redis ping timed out");
    } catch (error) {
      await Promise.resolve(client.disconnect()).catch(() => undefined);
      if (!isClosing()) state = "failed";
      requestReconnect();
      throw error;
    }
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    state = "closing";
    closePromise = (async () => {
      try {
        if (client.isOpen) {
          await bounded(client.quit(), options.connectTimeoutMs, "Redis close timed out");
        } else {
          await Promise.resolve(client.disconnect());
        }
      } catch (error) {
        logSanitizedError(options.logger, "Redis close did not complete cleanly", error);
        await Promise.resolve(client.disconnect()).catch(() => undefined);
      } finally {
        state = "closed";
      }
    })();
    return closePromise;
  };

  return {
    client,
    get state(): RedisState {
      return state;
    },
    connect,
    check,
    close,
  };
}

export type Redis = ReturnType<typeof createRedis>;
