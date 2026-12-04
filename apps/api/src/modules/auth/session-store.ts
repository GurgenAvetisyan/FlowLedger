import session, { type SessionData } from "express-session";

export interface SessionRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  pExpire(key: string, milliseconds: number): Promise<unknown>;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

const setIndexedSessionScript = `
redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2])
redis.call("SADD", KEYS[2], ARGV[3])
local ttl = redis.call("PTTL", KEYS[2])
local requested = tonumber(ARGV[2])
if ttl < requested then
  redis.call("PEXPIRE", KEYS[2], requested)
end
return 1
`;

const revokeUserSessionsScript = `
local members = redis.call("SMEMBERS", KEYS[1])
local removed = 0
for _, sid in ipairs(members) do
  if ARGV[2] == "" or sid ~= ARGV[2] then
    redis.call("DEL", ARGV[1] .. sid)
    redis.call("SREM", KEYS[1], sid)
    removed = removed + 1
  end
end
if ARGV[2] == "" then
  redis.call("DEL", KEYS[1])
end
return removed
`;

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

  private userSessionsKey(userId: string): string {
    return `${this.prefix}user:${userId}`;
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
    const ttlMs = this.ttl(value);
    const serialized = JSON.stringify(value);
    const userId = value.userId;
    const operation =
      userId && this.redis.eval
        ? this.redis.eval(setIndexedSessionScript, {
            keys: [this.key(sessionId), this.userSessionsKey(userId)],
            arguments: [serialized, String(ttlMs), sessionId],
          })
        : this.redis.set(this.key(sessionId), serialized, { PX: ttlMs });
    void bounded(operation, this.timeoutMs)
      .then(() => callback?.())
      .catch((error: unknown) => callback?.(error));
  }

  override destroy(sessionId: string, callback?: (error?: unknown) => void) {
    void bounded(this.redis.del(this.key(sessionId)), this.timeoutMs)
      .then(() => callback?.())
      .catch((error: unknown) => callback?.(error));
  }

  override touch(sessionId: string, value: SessionData, callback?: (error?: unknown) => void) {
    const ttlMs = this.ttl(value);
    const operation = Promise.all([
      this.redis.pExpire(this.key(sessionId), ttlMs),
      value.userId
        ? this.redis.pExpire(this.userSessionsKey(value.userId), ttlMs)
        : Promise.resolve(),
    ]);
    void bounded(operation, this.timeoutMs)
      .then(() => callback?.())
      .catch((error: unknown) => callback?.(error));
  }

  async revokeUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    if (!this.redis.eval) return 0;
    const removed = await bounded(
      this.redis.eval(revokeUserSessionsScript, {
        keys: [this.userSessionsKey(userId)],
        arguments: [this.prefix, exceptSessionId ?? ""],
      }),
      this.timeoutMs,
    );
    return typeof removed === "number" ? removed : 0;
  }
}
