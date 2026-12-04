import {
  authResponseSchema,
  changePasswordRequestSchema,
  changePasswordResponseSchema,
  csrfResponseSchema,
  loginRequestSchema,
  registerRequestSchema,
  updateUserProfileRequestSchema,
  updateUserProfileResponseSchema,
} from "@flowledger/shared";
import type { csrfSync } from "csrf-sync";
import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { HttpError } from "../../middleware/errors.js";
import { isDuplicateEmailError } from "../users/repository.js";
import { clearSessionCookie } from "./cookies.js";
import { toAuthResponse, toPublicUser } from "./dto.js";
import { hashPassword, verifyPassword } from "./password.js";
import type { LoginRateLimiter, PasswordChangeRateLimiter } from "./rate-limit.js";
import type { AuthRepository } from "./types.js";

type CsrfUtilities = ReturnType<typeof csrfSync>;

export interface AuthRouteOptions {
  repository: AuthRepository;
  rateLimiter: Pick<LoginRateLimiter, "consume">;
  passwordChangeRateLimiter?: Pick<PasswordChangeRateLimiter, "consume">;
  revokeUserSessions?: (userId: string) => Promise<number>;
  csrf: CsrfUtilities;
  allowedOrigins: ReadonlySet<string>;
  secureCookies: boolean;
}

export function asyncRoute(
  handler: (request: Request, response: Response) => Promise<void>,
): RequestHandler {
  return (request, response, next) => {
    void handler(request, response).catch(next);
  };
}

function requireJsonAndTrustedOrigin(allowedOrigins: ReadonlySet<string>): RequestHandler {
  return (request, _response, next) => {
    const origin = request.get("origin");
    if (!origin || !allowedOrigins.has(origin))
      return next(new HttpError(403, "Origin not allowed"));
    if (!request.is("application/json")) return next(new HttpError(415, "JSON required"));
    next();
  };
}

function regenerate(request: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    request.session.regenerate((error) =>
      error ? reject(new HttpError(503, "Authentication unavailable")) : resolve(),
    );
  });
}

function save(request: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    request.session.save((error) =>
      error ? reject(new HttpError(503, "Authentication unavailable")) : resolve(),
    );
  });
}

export function requireAuthentication(
  request: Request,
  _response: Response,
  next: NextFunction,
): void {
  if (!request.session.userId) {
    next(new HttpError(401, "Authentication required"));
    return;
  }
  next();
}

export function configureAuthRoutes(router: Router, options: AuthRouteOptions): void {
  const stateProtection = [
    requireJsonAndTrustedOrigin(options.allowedOrigins),
    options.csrf.csrfSynchronisedProtection,
  ];

  router.get(
    "/api/v1/auth/csrf",
    asyncRoute(async (request, response) => {
      const csrfToken = options.csrf.generateToken(request);
      await save(request);
      response
        .set("Cache-Control", "private, no-store")
        .json(csrfResponseSchema.parse({ csrfToken }));
    }),
  );

  router.post(
    "/api/v1/auth/register",
    ...stateProtection,
    asyncRoute(async (request, response) => {
      const input = registerRequestSchema.parse(request.body);
      const passwordHash = await hashPassword(input.password);
      let account;
      try {
        account = await options.repository.register(
          input.email,
          passwordHash,
          input.firstName,
          input.lastName,
          input.merchantName,
        );
      } catch (error) {
        if (isDuplicateEmailError(error)) throw new HttpError(409, "Unable to register");
        throw error;
      }
      // Registration is committed before session establishment. A session-store failure therefore
      // returns 503 while preserving the account so the user can recover through normal login.
      await regenerate(request);
      request.session.userId = account.user.id;
      await save(request);
      response
        .status(201)
        .set("Cache-Control", "private, no-store")
        .json(authResponseSchema.parse(toAuthResponse(account.user, [account.membership])));
    }),
  );

  router.post(
    "/api/v1/auth/login",
    ...stateProtection,
    asyncRoute(async (request, response) => {
      const input = loginRequestSchema.parse(request.body);
      await options.rateLimiter.consume(
        request.ip || request.socket.remoteAddress || "unknown",
        input.email,
      );
      const user = await options.repository.findUserByEmail(input.email);
      if (!(await verifyPassword(user?.passwordHash, input.password))) {
        throw new HttpError(401, "Invalid email or password");
      }
      if (!user || user.status !== "active") {
        throw new HttpError(401, "Invalid email or password");
      }
      const memberships = await options.repository.membershipsForUser(user.id);
      const platformOperator = options.repository.isPlatformOperator
        ? await options.repository.isPlatformOperator(user.id)
        : false;
      await regenerate(request);
      request.session.userId = user.id;
      await save(request);
      response
        .set("Cache-Control", "private, no-store")
        .json(authResponseSchema.parse(toAuthResponse(user, memberships, platformOperator)));
    }),
  );

  router.post(
    "/api/v1/auth/logout",
    ...stateProtection,
    requireAuthentication,
    asyncRoute(async (request, response) => {
      await new Promise<void>((resolve, reject) => {
        request.session.destroy((error) =>
          error ? reject(new HttpError(503, "Authentication unavailable")) : resolve(),
        );
      });
      clearSessionCookie(response, options.secureCookies);
      response.set("Cache-Control", "private, no-store").status(204).end();
    }),
  );

  router.get(
    "/api/v1/auth/me",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      const user = await options.repository.findUserById(userId);
      if (!user) throw new HttpError(401, "Authentication required");
      if (user.status !== "active") throw new HttpError(403, "Account unavailable");
      const memberships = await options.repository.membershipsForUser(user.id);
      const platformOperator = options.repository.isPlatformOperator
        ? await options.repository.isPlatformOperator(user.id)
        : false;
      response
        .set("Cache-Control", "private, no-store")
        .json(authResponseSchema.parse(toAuthResponse(user, memberships, platformOperator)));
    }),
  );

  router.patch(
    "/api/v1/auth/profile",
    ...stateProtection,
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      if (!options.repository.updateUserProfile) {
        throw new HttpError(503, "Profile updates unavailable");
      }
      const input = updateUserProfileRequestSchema.parse(request.body);
      const existing = await options.repository.findUserById(userId);
      if (!existing) throw new HttpError(401, "Authentication required");
      if (existing.status !== "active") throw new HttpError(403, "Account unavailable");
      const updated = await options.repository.updateUserProfile(userId, input);
      if (!updated) throw new HttpError(403, "Account unavailable");
      response
        .set("Cache-Control", "private, no-store")
        .json(updateUserProfileResponseSchema.parse({ user: toPublicUser(updated) }));
    }),
  );

  router.post(
    "/api/v1/auth/change-password",
    ...stateProtection,
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      if (!options.repository.updateUserPassword) {
        throw new HttpError(503, "Password updates unavailable");
      }
      if (options.passwordChangeRateLimiter) {
        await options.passwordChangeRateLimiter.consume(
          request.ip || request.socket.remoteAddress || "unknown",
          userId,
        );
      }
      const input = changePasswordRequestSchema.parse(request.body);
      const user = await options.repository.findUserById(userId);
      if (!user) throw new HttpError(401, "Authentication required");
      if (user.status !== "active") throw new HttpError(403, "Account unavailable");
      if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
        throw new HttpError(401, "Current password is incorrect");
      }
      const nextHash = await hashPassword(input.newPassword);
      const updated = await options.repository.updateUserPassword(userId, nextHash);
      if (!updated) throw new HttpError(403, "Account unavailable");

      if (options.revokeUserSessions) {
        await options.revokeUserSessions(userId);
      }
      await new Promise<void>((resolve, reject) => {
        request.session.destroy((error) =>
          error ? reject(new HttpError(503, "Authentication unavailable")) : resolve(),
        );
      });
      clearSessionCookie(response, options.secureCookies);
      response.set("Cache-Control", "private, no-store").json(
        changePasswordResponseSchema.parse({
          status: "password_changed",
          reauthenticationRequired: true,
        }),
      );
    }),
  );
}
