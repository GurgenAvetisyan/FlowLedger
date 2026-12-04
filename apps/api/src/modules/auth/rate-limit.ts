import { createHmac } from "node:crypto";
import { HttpError } from "../../middleware/errors.js";

export interface RateLimitRedis {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

const fixedWindowScript = `
local first = redis.call("INCR", KEYS[1])
if first == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
local second = redis.call("INCR", KEYS[2])
if second == 1 then redis.call("PEXPIRE", KEYS[2], ARGV[1]) end
return {first, second}
`;

function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new HttpError(503, "Authentication unavailable")),
      timeoutMs,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new HttpError(503, "Authentication unavailable"));
      },
    );
  });
}

export class LoginRateLimiter {
  constructor(
    private readonly redis: RateLimitRedis,
    private readonly secret: string,
    private readonly windowMs: number,
    private readonly maximum: number,
    private readonly timeoutMs: number,
  ) {}

  private digest(kind: "ip" | "account", value: string): string {
    return createHmac("sha256", this.secret).update(`${kind}:${value}`).digest("hex");
  }

  async consume(ip: string, normalizedEmail: string): Promise<void> {
    const result = await bounded(
      this.redis.eval(fixedWindowScript, {
        keys: [
          `flowledger:login:ip:${this.digest("ip", ip)}`,
          `flowledger:login:account:${this.digest("account", normalizedEmail)}`,
        ],
        arguments: [String(this.windowMs)],
      }),
      this.timeoutMs,
    );
    if (
      !Array.isArray(result) ||
      result.length !== 2 ||
      result.some((count) => typeof count !== "number")
    ) {
      throw new HttpError(503, "Authentication unavailable");
    }
    if (result.some((count) => typeof count === "number" && count > this.maximum)) {
      throw new HttpError(429, "Too many login attempts");
    }
  }
}

export class PasswordChangeRateLimiter {
  constructor(
    private readonly redis: RateLimitRedis,
    private readonly secret: string,
    private readonly windowMs: number,
    private readonly maximum: number,
    private readonly timeoutMs: number,
  ) {}

  private digest(kind: "ip" | "user", value: string): string {
    return createHmac("sha256", this.secret)
      .update(`password-change:${kind}:${value}`)
      .digest("hex");
  }

  async consume(ip: string, userId: string): Promise<void> {
    const result = await bounded(
      this.redis.eval(fixedWindowScript, {
        keys: [
          `flowledger:password-change:ip:${this.digest("ip", ip)}`,
          `flowledger:password-change:user:${this.digest("user", userId)}`,
        ],
        arguments: [String(this.windowMs)],
      }),
      this.timeoutMs,
    );
    if (
      !Array.isArray(result) ||
      result.length !== 2 ||
      result.some((count) => typeof count !== "number")
    ) {
      throw new HttpError(503, "Authentication unavailable");
    }
    if (result.some((count) => typeof count === "number" && count > this.maximum)) {
      throw new HttpError(429, "Too many password change attempts");
    }
  }
}
