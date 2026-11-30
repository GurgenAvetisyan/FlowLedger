import { z } from "zod";

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
  version: z.string().min(1),
});

const readyResponseSchema = z.object({
  status: z.literal("ready"),
  checks: z.object({
    postgres: z.literal("up"),
    redis: z.literal("up"),
  }),
});

const notReadyResponseSchema = z.object({
  status: z.literal("not_ready"),
  checks: z.union([
    z.object({ postgres: z.literal("down"), redis: z.literal("up") }),
    z.object({ postgres: z.literal("up"), redis: z.literal("down") }),
    z.object({ postgres: z.literal("down"), redis: z.literal("down") }),
  ]),
});

export const readinessResponseSchema = z.discriminatedUnion("status", [
  readyResponseSchema,
  notReadyResponseSchema,
]);

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
