import { createHmac } from "node:crypto";
import { HttpError } from "../../middleware/errors.js";
import type { RateLimitRedis } from "../auth/rate-limit.js";

const fixedWindowScript = `
local first = redis.call("INCR", KEYS[1])
if first == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
local second = redis.call("INCR", KEYS[2])
if second == 1 then redis.call("PEXPIRE", KEYS[2], ARGV[1]) end
return {first, second}
`;

function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HttpError(503, "Checkout unavailable")), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new HttpError(503, "Checkout unavailable"));
      },
    );
  });
}

export class CheckoutRateLimiter {
  constructor(
    private readonly redis: RateLimitRedis,
    private readonly secret: string,
    private readonly windowMs: number,
    private readonly maximum: number,
    private readonly timeoutMs: number,
  ) {}

  private digest(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("hex");
  }

  async consume(
    scope: "link" | "checkout" | "simulator" | "crypto",
    ip: string,
    token: string,
  ): Promise<void> {
    const result = await bounded(
      this.redis.eval(fixedWindowScript, {
        keys: [
          `flowledger:public:${scope}:ip:${this.digest(ip)}`,
          `flowledger:public:${scope}:token:${this.digest(token)}`,
        ],
        arguments: [String(this.windowMs)],
      }),
      this.timeoutMs,
    );
    if (
      !Array.isArray(result) ||
      result.length !== 2 ||
      result.some((value) => typeof value !== "number")
    ) {
      throw new HttpError(503, "Checkout unavailable");
    }
    if (result.some((value) => typeof value === "number" && value > this.maximum)) {
      throw new HttpError(429, "Too many checkout requests");
    }
  }
}
