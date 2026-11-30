import session, { type SessionData } from "express-session";

export interface SessionRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  pExpire(key: string, milliseconds: number): Promise<unknown>;
}

function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Session store unavailable")), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new Error("Session store unavailable"));
      },
    );
  });
}

function isSessionData(value: unknown): value is SessionData {
  return typeof value === "object" && value !== null && "cookie" in value;
}

export class BoundedRedisSessionStore extends session.Store {
  constructor(
    private readonly redis: SessionRedis,
    private readonly prefix: string,
    private readonly ttlMs: number,
    private readonly timeoutMs: number,
  ) {
    super();
  }

  private key(sessionId: string): string {
    return `${this.prefix}${sessionId}`;
  }

  private ttl(sessionData: SessionData): number {
    return Math.max(1, sessionData.cookie.maxAge ?? this.ttlMs);
  }

  override get(
    sessionId: string,
    callback: (error: unknown, session?: SessionData | null) => void,
  ) {
    void bounded(this.redis.get(this.key(sessionId)), this.timeoutMs)
      .then((value) => {
        if (value === null) return callback(null, null);
        const parsed: unknown = JSON.parse(value);
        if (!isSessionData(parsed)) throw new Error("Invalid session data");
        callback(null, parsed);
      })
      .catch(callback);
  }

  override set(sessionId: string, value: SessionData, callback?: (error?: unknown) => void) {
    void bounded(
      this.redis.set(this.key(sessionId), JSON.stringify(value), { PX: this.ttl(value) }),
      this.timeoutMs,
    )
      .then(() => callback?.())
      .catch((error: unknown) => callback?.(error));
  }

  override destroy(sessionId: string, callback?: (error?: unknown) => void) {
    void bounded(this.redis.del(this.key(sessionId)), this.timeoutMs)
      .then(() => callback?.())
      .catch((error: unknown) => callback?.(error));
  }

  override touch(sessionId: string, value: SessionData, callback?: (error?: unknown) => void) {
    void bounded(this.redis.pExpire(this.key(sessionId), this.ttl(value)), this.timeoutMs)
      .then(() => callback?.())
      .catch((error: unknown) => callback?.(error));
  }
}
