import { errorResponseSchema } from "@flowledger/shared";
import type { ErrorRequestHandler, NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ValidatedLocals<T> extends Record<string, unknown> {
  validated: T;
}

export const validate =
  <T>(schema: ZodType<T>) =>
  (request: Request, response: Response<unknown, ValidatedLocals<T>>, next: NextFunction): void => {
    try {
      response.locals.validated = schema.parse({
        body: request.body,
        params: request.params,
        query: request.query,
      });
      next();
    } catch (error) {
      next(error);
    }
  };

export function validated<T>(response: Response<unknown, ValidatedLocals<T>>): T {
  return response.locals.validated;
}

export const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
  void _next;

  if (error instanceof ZodError) {
    response.status(400).json(errorResponseSchema.parse({ error: "Invalid request" }));
    return;
  }

  const csrfFailure =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EBADCSRFTOKEN";
  const sessionFailure = error instanceof Error && error.message === "Session store unavailable";
  const status = csrfFailure
    ? 403
    : sessionFailure
      ? 503
      : error instanceof HttpError
        ? error.status
        : 500;
  if (status >= 500) {
    request.log.error(
      { errorType: error instanceof Error ? error.name : "UnknownError" },
      "Unhandled request error",
    );
  }
  const message =
    status >= 500
      ? "Internal server error"
      : csrfFailure
        ? "Invalid CSRF token"
        : error instanceof Error
          ? error.message
          : "Request failed";
  response.status(status).json(errorResponseSchema.parse({ error: message }));
};
