import {
  authResponseSchema,
  csrfResponseSchema,
  errorResponseSchema,
  type AuthResponse,
  type LoginRequest,
  type RegisterRequest,
} from "@flowledger/shared";
import type { ZodType } from "zod";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function parseError(response: Response): Promise<ApiError> {
  try {
    const body: unknown = await response.json();
    const parsed = errorResponseSchema.safeParse(body);
    return new ApiError(response.status, parsed.success ? parsed.data.error : "Request failed");
  } catch {
    return new ApiError(response.status, "Request failed");
  }
}

async function request<T>(path: string, schema: ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: "include" });
  if (!response.ok) throw await parseError(response);
  const body: unknown = await response.json();
  return schema.parse(body);
}

async function csrfToken(): Promise<string> {
  const response = await request("/api/v1/auth/csrf", csrfResponseSchema);
  return response.csrfToken;
}

async function authMutation(
  path: string,
  body?: LoginRequest | RegisterRequest,
): Promise<AuthResponse | undefined> {
  const token = await csrfToken();
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "x-csrf-token": token,
    },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) throw await parseError(response);
  if (response.status === 204) return undefined;
  const payload: unknown = await response.json();
  return authResponseSchema.parse(payload);
}

export const authApi = {
  session: () => request("/api/v1/auth/me", authResponseSchema),
  login: (input: LoginRequest) => authMutation("/api/v1/auth/login", input),
  register: (input: RegisterRequest) => authMutation("/api/v1/auth/register", input),
  logout: () => authMutation("/api/v1/auth/logout"),
};
