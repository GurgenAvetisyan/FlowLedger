import { z } from "zod";

export const healthResponseSchema = z
  .object({
    status: z.literal("ok"),
    version: z.string().min(1),
  })
  .strict();

const readyResponseSchema = z
  .object({
    status: z.literal("ready"),
    checks: z
      .object({
        postgres: z.literal("up"),
        redis: z.literal("up"),
      })
      .strict(),
  })
  .strict();

const notReadyResponseSchema = z
  .object({
    status: z.literal("not_ready"),
    checks: z.union([
      z.object({ postgres: z.literal("down"), redis: z.literal("up") }).strict(),
      z.object({ postgres: z.literal("up"), redis: z.literal("down") }).strict(),
      z.object({ postgres: z.literal("down"), redis: z.literal("down") }).strict(),
    ]),
  })
  .strict();

export const readinessResponseSchema = z.discriminatedUnion("status", [
  readyResponseSchema,
  notReadyResponseSchema,
]);

export const emailSchema = z.string().trim().toLowerCase().email().max(254);
export const passwordSchema = z.string().min(12).max(128);
export const userStatusSchema = z.enum(["active", "suspended", "disabled"]);
export const merchantStatusSchema = z.enum(["active", "suspended"]);
export const membershipRoleSchema = z.enum(["owner", "admin", "viewer"]);
export const personNameSchema = z.string().trim().min(1).max(100);
export const currencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);

export const registerRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    firstName: personNameSchema,
    lastName: personNameSchema,
    merchantName: z.string().trim().min(1).max(120),
  })
  .strict();

export const loginRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
  })
  .strict();

export const publicUserSchema = z
  .object({
    id: z.string().uuid(),
    email: emailSchema,
    firstName: personNameSchema,
    lastName: personNameSchema,
    status: userStatusSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const merchantSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(120),
    slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    defaultCurrency: currencyCodeSchema,
    status: merchantStatusSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const membershipSchema = z
  .object({
    merchant: merchantSchema,
    role: membershipRoleSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const authResponseSchema = z
  .object({
    user: publicUserSchema,
    memberships: z.array(membershipSchema),
  })
  .strict();

export const csrfResponseSchema = z.object({ csrfToken: z.string().min(32) }).strict();
export const errorResponseSchema = z
  .object({
    error: z.string().min(1),
  })
  .strict();

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type PublicUser = z.infer<typeof publicUserSchema>;
export type Merchant = z.infer<typeof merchantSchema>;
export type Membership = z.infer<typeof membershipSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;
export type CsrfResponse = z.infer<typeof csrfResponseSchema>;
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
