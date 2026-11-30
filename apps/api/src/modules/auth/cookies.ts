import type { CookieOptions, Response } from "express";
import type { CookieOptions as SessionCookieOptions } from "express-session";

export const sessionCookieName = "flowledger.sid";

export function sessionCookieOptions(secure: boolean, maxAge: number): SessionCookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge,
  };
}

export function clearSessionCookie(response: Response, secure: boolean): void {
  const options: CookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
  };
  response.clearCookie(sessionCookieName, options);
}
