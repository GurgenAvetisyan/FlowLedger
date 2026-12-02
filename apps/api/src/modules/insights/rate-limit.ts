import { createHmac } from "node:crypto";
import { HttpError } from "../../middleware/errors.js";
import type { RateLimitRedis } from "../auth/rate-limit.js";

const dualFixedWindowScript = `
local userCount = redis.call("INCR", KEYS[1])
if userCount == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
local merchantCount = redis.call("INCR", KEYS[2])
if merchantCount == 1 then redis.call("PEXPIRE", KEYS[2], ARGV[2]) end
return {userCount, merchantCount}
`;

function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new HttpError(503, "Insights rate limiter unavailable")),
      timeoutMs,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new HttpError(503, "Insights rate limiter unavailable"));
      },
    );
  });
}

export interface InsightsRateLimitConfig {
  userWindowMs: number;
  userMax: number;
  merchantWindowMs: number;
  merchantMax: number;
  timeoutMs: number;
}

export class InsightsRateLimiter {
  constructor(
    private readonly redis: RateLimitRedis,
    private readonly secret: string,
    private readonly config: InsightsRateLimitConfig,
  ) {}

  private digest(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("hex");
  }

  async consume(
    scope: "overview" | "ask" | "refresh",
    userId: string,
    merchantId: string,
  ): Promise<void> {
    const result = await bounded(
      this.redis.eval(dualFixedWindowScript, {
        keys: [
          `flowledger:insights:rl:${scope}:user:${this.digest(userId)}`,
          `flowledger:insights:rl:${scope}:merchant:${this.digest(merchantId)}`,
        ],
        arguments: [String(this.config.userWindowMs), String(this.config.merchantWindowMs)],
      }),
      this.config.timeoutMs,
    );

    if (
      !Array.isArray(result) ||
      result.length !== 2 ||
      typeof result[0] !== "number" ||
      typeof result[1] !== "number"
    ) {
      throw new HttpError(503, "Insights rate limiter unavailable");
    }

    if (result[0] > this.config.userMax || result[1] > this.config.merchantMax) {
      throw new HttpError(429, "Too many financial insights requests");
    }
  }
}
