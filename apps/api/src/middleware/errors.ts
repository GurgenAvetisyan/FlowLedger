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
    response.status(400).json({ error: "Invalid request" });
    return;
  }

  const status = error instanceof HttpError ? error.status : 500;
  if (status >= 500) {
    request.log.error(
      { errorType: error instanceof Error ? error.name : "UnknownError" },
      "Unhandled request error",
    );
  }
  response.status(status).json({ error: status >= 500 ? "Internal server error" : error.message });
};
