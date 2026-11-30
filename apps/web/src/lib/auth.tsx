import type { AuthResponse } from "@flowledger/shared";
import { useQuery } from "@tanstack/react-query";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { ApiError, authApi } from "./api-client";

export const sessionQueryKey = ["auth", "session"] as const;

export function useSession() {
  return useQuery({
    queryKey: sessionQueryKey,
    queryFn: authApi.session,
    retry: (count, error) => !(error instanceof ApiError && error.status === 401) && count < 1,
    retryDelay: 0,
  });
}

export function safeReturnTo(value: string | null, fallback = "/"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return fallback;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin) return fallback;
    if (url.pathname === "/login" || url.pathname === "/register") return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

export function SessionLoading() {
  return (
    <div className="grid min-h-screen place-items-center bg-background text-foreground">
      <p className="animate-pulse text-sm text-muted-foreground" role="status">
        Loading your workspace…
      </p>
    </div>
  );
}

export function ProtectedRoute() {
  const session = useSession();
  const location = useLocation();

  if (session.isPending) return <SessionLoading />;
  if (session.error instanceof ApiError && session.error.status === 401) {
    const returnTo = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to={`/login?returnTo=${encodeURIComponent(returnTo)}`} replace />;
  }
  if (session.isError) {
    return (
      <div className="grid min-h-screen place-items-center bg-background p-6 text-center">
        <div>
          <h1 className="text-xl font-semibold">Authentication service unavailable</h1>
          <p className="mt-2 text-sm text-muted-foreground">Please try again shortly.</p>
        </div>
      </div>
    );
  }
  return <Outlet context={session.data satisfies AuthResponse} />;
}

export function PublicOnlyRoute() {
  const session = useSession();
  const location = useLocation();
  if (session.isPending) return <SessionLoading />;
  if (session.isSuccess) {
    const params = new URLSearchParams(location.search);
    return <Navigate to={safeReturnTo(params.get("returnTo"))} replace />;
  }
  return <Outlet />;
}
