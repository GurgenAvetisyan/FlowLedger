import { zodResolver } from "@hookform/resolvers/zod";
import { loginRequestSchema, type LoginRequest } from "@flowledger/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AuthLayout } from "@/components/auth/auth-layout";
import { PasswordInput } from "@/components/auth/password-input";
import { Button } from "@/components/ui/button";
import { FormField, Input } from "@/components/ui/form";
import { ApiError, authApi } from "@/lib/api-client";
import { safeReturnTo, sessionQueryKey } from "@/lib/auth";

export default function LoginPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const form = useForm<LoginRequest>({
    resolver: zodResolver(loginRequestSchema),
    defaultValues: { email: "", password: "" },
  });
  const login = useMutation({
    mutationFn: authApi.login,
    onSuccess: (session) => {
      if (session) queryClient.setQueryData(sessionQueryKey, session);
      navigate(safeReturnTo(new URLSearchParams(location.search).get("returnTo")), {
        replace: true,
      });
    },
  });
  const searchParams = new URLSearchParams(location.search);
  const passwordChanged = searchParams.get("reason") === "password_changed";
  const message =
    login.error instanceof ApiError && login.error.status === 503
      ? "Authentication is temporarily unavailable. Please try again."
      : login.isError
        ? "Unable to sign in with those credentials."
        : undefined;

  return (
    <AuthLayout>
      <h1 className="text-3xl font-semibold tracking-tight">Welcome back</h1>
      <p className="mt-2 text-sm text-muted-foreground">Sign in to your merchant workspace.</p>
      {passwordChanged ? (
        <p
          role="status"
          className="mt-4 rounded-lg border border-success/30 bg-success/10 p-3 text-sm text-success"
        >
          Your password was updated and existing sessions were revoked. Sign in with your new
          password.
        </p>
      ) : null}
      <form className="mt-8 space-y-5" onSubmit={form.handleSubmit((data) => login.mutate(data))}>
        <FormField label="Email address" error={form.formState.errors.email?.message}>
          {(accessibility) => (
            <Input
              {...form.register("email")}
              {...accessibility}
              type="email"
              autoComplete="email"
              inputMode="email"
            />
          )}
        </FormField>
        <FormField label="Password" error={form.formState.errors.password?.message}>
          {(accessibility) => (
            <PasswordInput
              {...form.register("password")}
              {...accessibility}
              autoComplete="current-password"
            />
          )}
        </FormField>
        {message ? (
          <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
            {message}
          </p>
        ) : null}
        <Button className="w-full" size="lg" type="submit" disabled={login.isPending}>
          {login.isPending ? "Signing in…" : "Sign in"}
        </Button>
      </form>
      <p className="mt-7 text-center text-sm text-muted-foreground">
        New to FlowLedger?{" "}
        <Link
          className="font-medium text-primary underline-offset-4 hover:underline"
          to="/register"
        >
          Create an account
        </Link>
      </p>
    </AuthLayout>
  );
}
