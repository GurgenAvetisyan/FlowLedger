import type { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api-client";

export async function authenticatedRequest<T>(
  queryClient: QueryClient,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await queryClient.invalidateQueries({ queryKey: ["auth", "session"] });
    }
    throw error;
  }
}
