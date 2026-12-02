import { createHmac } from "node:crypto";
import type { Redis } from "ioredis";
import { HttpError } from "../../middleware/errors.js";

const RATE_LIMIT_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`;

export class OperationsRateLimiter {
  constructor(
    private readonly redis: Pick<Redis, "eval">,
    private readonly secret: string,
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly timeoutMs: number,
  ) {}

  async consume(operatorUserId: string, scope: "create" | "read"): Promise<void> {
    const keyHash = createHmac("sha256", this.secret)
      .update(`${scope}:${operatorUserId}`)
      .digest("hex");
    const redisKey = `flowledger:ops:rl:${scope}:${keyHash}`;
    const limit = scope === "read" ? this.maxRequests * 5 : this.maxRequests;

    let count: number;
    try {
      const result = await Promise.race([
        this.redis.eval(RATE_LIMIT_SCRIPT, 1, redisKey, String(this.windowMs)),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Redis rate limit timeout")), this.timeoutMs),
        ),
      ]);
      count = Number(result);
    } catch {
      throw new HttpError(503, "Operations rate limiting is temporarily unavailable");
    }

    if (!Number.isFinite(count) || count > limit) {
      throw new HttpError(429, "Too many operations requests; please retry shortly");
    }
  }
}
