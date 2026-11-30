import { zodResolver } from "@hookform/resolvers/zod";
import { registerRequestSchema, type RegisterRequest } from "@flowledger/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { Link, useNavigate } from "react-router-dom";
import { AuthLayout } from "@/components/auth/auth-layout";
import { PasswordInput } from "@/components/auth/password-input";
import { Button } from "@/components/ui/button";
import { FormField, Input } from "@/components/ui/form";
import { ApiError, authApi } from "@/lib/api-client";
import { sessionQueryKey } from "@/lib/auth";

export default function RegisterPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const form = useForm<RegisterRequest>({
    resolver: zodResolver(registerRequestSchema),
    defaultValues: { firstName: "", lastName: "", email: "", password: "", merchantName: "" },
  });
  const registerAccount = useMutation({
    mutationFn: authApi.register,
    onSuccess: (session) => {
      if (session) queryClient.setQueryData(sessionQueryKey, session);
      navigate("/", { replace: true });
    },
  });
  const message =
    registerAccount.error instanceof ApiError && registerAccount.error.status === 503
      ? "Registration is temporarily unavailable. Please try again."
      : registerAccount.isError
        ? "Unable to create an account. Check your details and try again."
        : undefined;

  return (
    <AuthLayout>
      <h1 className="text-3xl font-semibold tracking-tight">Create your workspace</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Start with an owner account and your first merchant.
      </p>
      <form
        className="mt-8 space-y-4"
        onSubmit={form.handleSubmit((data) => registerAccount.mutate(data))}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="First name" error={form.formState.errors.firstName?.message}>
            {(accessibility) => (
              <Input {...form.register("firstName")} {...accessibility} autoComplete="given-name" />
            )}
          </FormField>
          <FormField label="Last name" error={form.formState.errors.lastName?.message}>
            {(accessibility) => (
              <Input {...form.register("lastName")} {...accessibility} autoComplete="family-name" />
            )}
          </FormField>
        </div>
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
              autoComplete="new-password"
            />
          )}
        </FormField>
        <FormField label="Merchant name" error={form.formState.errors.merchantName?.message}>
          {(accessibility) => (
            <Input
              {...form.register("merchantName")}
              {...accessibility}
              autoComplete="organization"
            />
          )}
        </FormField>
        {message ? (
          <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
            {message}
          </p>
        ) : null}
        <Button className="w-full" size="lg" type="submit" disabled={registerAccount.isPending}>
          {registerAccount.isPending ? "Creating account…" : "Create account"}
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link className="font-medium text-primary underline-offset-4 hover:underline" to="/login">
          Sign in
        </Link>
      </p>
    </AuthLayout>
  );
}
