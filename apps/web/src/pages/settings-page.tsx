import {
  changePasswordRequestSchema,
  updateMerchantProfileRequestSchema,
  updateUserProfileRequestSchema,
  type UpdateMerchantProfileRequest,
  type UpdateUserProfileRequest,
} from "@flowledger/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Lock, Monitor, Moon, RefreshCw, Shield, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { z } from "zod";
import { PasswordInput } from "@/components/auth/password-input";
import { useWorkspace } from "@/components/layout/app-shell";
import { formatUtcDate } from "@/components/payments/payment-detail-dialog";
import { PageHeader } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/data";
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from "@/components/ui/display";
import { FormField, Input } from "@/components/ui/form";
import { ApiError, authApi, settingsApi, settingsQueryKeys } from "@/lib/api-client";
import { sessionQueryKey } from "@/lib/auth";
import { authenticatedRequest } from "@/lib/authenticated-request";
import { useTheme, type Theme } from "@/providers/theme-provider";

const passwordFormSchema = z
  .object({
    currentPassword: z.string().min(1, "Current password is required").max(128),
    newPassword: z.string().min(12, "Password must be at least 12 characters").max(128),
    confirmPassword: z.string().min(1, "Please confirm your new password").max(128),
  })
  .refine((value) => value.newPassword === value.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  })
  .refine((value) => value.newPassword !== value.currentPassword, {
    message: "New password must differ from current password",
    path: ["newPassword"],
  });

type PasswordFormValues = z.infer<typeof passwordFormSchema>;

const themeOptions: Array<{ value: Theme; label: string; description: string; icon: typeof Sun }> =
  [
    {
      value: "light",
      label: "Light",
      description: "Always use the light surface palette.",
      icon: Sun,
    },
    {
      value: "dark",
      label: "Dark",
      description: "Always use the dark surface palette.",
      icon: Moon,
    },
    {
      value: "system",
      label: "System",
      description: "Match your operating system appearance preference.",
      icon: Monitor,
    },
  ];

export function SettingsPage() {
  const { session, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const merchantId = membership?.merchant.id ?? "";

  const [merchantSaved, setMerchantSaved] = useState(false);
  const [profileSaved, setProfileSaved] = useState(false);

  const settingsQuery = useQuery({
    queryKey: settingsQueryKeys.detail(merchantId),
    queryFn: () => authenticatedRequest(queryClient, () => settingsApi.get(merchantId)),
    enabled: Boolean(merchantId),
  });

  const merchantForm = useForm<UpdateMerchantProfileRequest>({
    resolver: zodResolver(updateMerchantProfileRequestSchema),
    defaultValues: { name: membership?.merchant.name ?? "" },
  });

  const userForm = useForm<UpdateUserProfileRequest>({
    resolver: zodResolver(updateUserProfileRequestSchema),
    defaultValues: {
      firstName: session.user.firstName,
      lastName: session.user.lastName,
    },
  });

  const passwordForm = useForm<PasswordFormValues>({
    resolver: zodResolver(passwordFormSchema),
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });

  useEffect(() => {
    const nextName = settingsQuery.data?.merchant.name ?? membership?.merchant.name ?? "";
    merchantForm.reset({ name: nextName });
    setMerchantSaved(false);
  }, [merchantId, settingsQuery.data?.merchant.name, membership?.merchant.name]);

  useEffect(() => {
    userForm.reset({
      firstName: session.user.firstName,
      lastName: session.user.lastName,
    });
  }, [session.user.firstName, session.user.lastName]);

  const updateMerchantMutation = useMutation({
    mutationFn: (input: UpdateMerchantProfileRequest) =>
      authenticatedRequest(queryClient, () => settingsApi.updateMerchantProfile(merchantId, input)),
    onSuccess: async () => {
      setMerchantSaved(true);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: sessionQueryKey }),
        queryClient.invalidateQueries({ queryKey: settingsQueryKeys.detail(merchantId) }),
      ]);
    },
  });

  const updateUserMutation = useMutation({
    mutationFn: (input: UpdateUserProfileRequest) =>
      authenticatedRequest(queryClient, () => authApi.updateProfile(input)),
    onSuccess: async () => {
      setProfileSaved(true);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: sessionQueryKey }),
        queryClient.invalidateQueries({ queryKey: settingsQueryKeys.detail(merchantId) }),
      ]);
    },
  });

  const changePasswordMutation = useMutation({
    mutationFn: (input: PasswordFormValues) => {
      const payload = changePasswordRequestSchema.parse({
        currentPassword: input.currentPassword,
        newPassword: input.newPassword,
      });
      return authApi.changePassword(payload);
    },
    onSuccess: () => {
      passwordForm.reset();
      queryClient.removeQueries({
        predicate: ({ queryKey }) =>
          queryKey.some(
            (key) =>
              typeof key === "string" &&
              [
                "auth",
                "user",
                "merchant",
                "merchant-payments",
                "payment-links",
                "insights",
                "merchant-insights",
                "operations",
              ].includes(key),
          ),
      });
      navigate("/login?reason=password_changed", { replace: true });
    },
  });

  const settings = settingsQuery.data;
  const canEditMerchant = settings?.canEditMerchantProfile ?? false;

  const passwordErrorMessage =
    changePasswordMutation.error instanceof ApiError
      ? changePasswordMutation.error.status === 401
        ? "Current password is incorrect."
        : changePasswordMutation.error.status === 429
          ? "Too many password change attempts. Please try again later."
          : changePasswordMutation.error.message
      : changePasswordMutation.isError
        ? "Password could not be updated. Please try again."
        : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Manage merchant details, personal profile, account security, access visibility, and appearance."
      />

      {settingsQuery.isPending ? (
        <div className="space-y-4">
          <Skeleton className="h-52 rounded-xl" />
          <Skeleton className="h-52 rounded-xl" />
          <Skeleton className="h-52 rounded-xl" />
        </div>
      ) : settingsQuery.isError ? (
        <Card role="alert">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-6">
            <p className="text-sm">Workspace settings could not be loaded.</p>
            <Button variant="outline" onClick={() => void settingsQuery.refetch()}>
              <RefreshCw className="mr-2 size-4" aria-hidden="true" />
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : !settings ? null : (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>Merchant profile</CardTitle>
                <Badge variant="outline">{settings.merchant.status}</Badge>
              </div>
              <CardDescription>
                {canEditMerchant
                  ? "Update your merchant display name. Slug, default currency, and status are read-only."
                  : "Viewer accounts have read-only access to merchant profile settings."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <form
                className="space-y-4"
                onSubmit={merchantForm.handleSubmit((data) => {
                  setMerchantSaved(false);
                  updateMerchantMutation.mutate(data);
                })}
              >
                <FormField
                  label="Merchant name"
                  error={merchantForm.formState.errors.name?.message}
                >
                  {(accessibility) => (
                    <Input
                      {...merchantForm.register("name")}
                      {...accessibility}
                      disabled={!canEditMerchant || updateMerchantMutation.isPending}
                    />
                  )}
                </FormField>

                <dl className="grid gap-3 rounded-lg border p-3 text-sm sm:grid-cols-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">Slug</dt>
                    <dd className="mt-1 truncate font-mono text-xs font-medium">
                      {settings.merchant.slug}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Default currency</dt>
                    <dd className="mt-1 font-medium">{settings.merchant.defaultCurrency}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Status</dt>
                    <dd className="mt-1 font-medium capitalize">{settings.merchant.status}</dd>
                  </div>
                </dl>

                {updateMerchantMutation.isError ? (
                  <p role="alert" className="text-sm text-destructive">
                    {updateMerchantMutation.error instanceof ApiError
                      ? updateMerchantMutation.error.message
                      : "Merchant profile could not be updated."}
                  </p>
                ) : null}
                {merchantSaved ? (
                  <p role="status" className="flex items-center gap-1.5 text-sm text-success">
                    <Check className="size-4" aria-hidden="true" />
                    Merchant profile saved.
                  </p>
                ) : null}

                {canEditMerchant ? (
                  <Button type="submit" disabled={updateMerchantMutation.isPending}>
                    {updateMerchantMutation.isPending ? "Saving…" : "Save merchant profile"}
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Only merchant owners and admins can edit the merchant name.
                  </p>
                )}
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>User profile</CardTitle>
                <Badge variant="outline" className="capitalize">
                  {session.user.status}
                </Badge>
              </div>
              <CardDescription>
                Update your personal display name. Email address and account status are read-only.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <form
                className="space-y-4"
                onSubmit={userForm.handleSubmit((data) => {
                  setProfileSaved(false);
                  updateUserMutation.mutate(data);
                })}
              >
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField
                    label="First name"
                    error={userForm.formState.errors.firstName?.message}
                  >
                    {(accessibility) => (
                      <Input
                        {...userForm.register("firstName")}
                        {...accessibility}
                        autoComplete="given-name"
                        disabled={updateUserMutation.isPending}
                      />
                    )}
                  </FormField>
                  <FormField label="Last name" error={userForm.formState.errors.lastName?.message}>
                    {(accessibility) => (
                      <Input
                        {...userForm.register("lastName")}
                        {...accessibility}
                        autoComplete="family-name"
                        disabled={updateUserMutation.isPending}
                      />
                    )}
                  </FormField>
                </div>

                <dl className="grid gap-3 rounded-lg border p-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-muted-foreground">Email address</dt>
                    <dd className="mt-1 truncate font-medium">{session.user.email}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Account status</dt>
                    <dd className="mt-1 font-medium capitalize">{session.user.status}</dd>
                  </div>
                </dl>

                {updateUserMutation.isError ? (
                  <p role="alert" className="text-sm text-destructive">
                    {updateUserMutation.error instanceof ApiError
                      ? updateUserMutation.error.message
                      : "Profile could not be updated."}
                  </p>
                ) : null}
                {profileSaved ? (
                  <p role="status" className="flex items-center gap-1.5 text-sm text-success">
                    <Check className="size-4" aria-hidden="true" />
                    User profile saved.
                  </p>
                ) : null}

                <Button type="submit" disabled={updateUserMutation.isPending}>
                  {updateUserMutation.isPending ? "Saving…" : "Save user profile"}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Lock className="size-4 text-muted-foreground" aria-hidden="true" />
                <CardTitle>Account security</CardTitle>
              </div>
              <CardDescription>
                Change your password. Updating your password revokes all active sessions and
                requires signing in again.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                className="space-y-4"
                onSubmit={passwordForm.handleSubmit((data) => changePasswordMutation.mutate(data))}
              >
                <FormField
                  label="Current password"
                  error={passwordForm.formState.errors.currentPassword?.message}
                >
                  {(accessibility) => (
                    <PasswordInput
                      {...passwordForm.register("currentPassword")}
                      {...accessibility}
                      autoComplete="current-password"
                      disabled={changePasswordMutation.isPending}
                    />
                  )}
                </FormField>
                <FormField
                  label="New password"
                  error={passwordForm.formState.errors.newPassword?.message}
                >
                  {(accessibility) => (
                    <PasswordInput
                      {...passwordForm.register("newPassword")}
                      {...accessibility}
                      autoComplete="new-password"
                      disabled={changePasswordMutation.isPending}
                    />
                  )}
                </FormField>
                <FormField
                  label="Confirm new password"
                  error={passwordForm.formState.errors.confirmPassword?.message}
                >
                  {(accessibility) => (
                    <PasswordInput
                      {...passwordForm.register("confirmPassword")}
                      {...accessibility}
                      autoComplete="new-password"
                      disabled={changePasswordMutation.isPending}
                    />
                  )}
                </FormField>
                {passwordErrorMessage ? (
                  <p role="alert" className="text-sm text-destructive">
                    {passwordErrorMessage}
                  </p>
                ) : null}
                <Button type="submit" disabled={changePasswordMutation.isPending}>
                  {changePasswordMutation.isPending ? "Updating password…" : "Update password"}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Appearance</CardTitle>
              <CardDescription>
                Choose how FlowLedger looks on this device. Preferences are saved locally and sync
                with the header theme menu.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3" role="radiogroup" aria-label="Theme preference">
              {themeOptions.map(({ value, label, description, icon: Icon }) => {
                const selected = theme === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setTheme(value)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg border p-3.5 text-left transition-colors ${
                      selected ? "border-primary bg-primary/5" : "border-border hover:bg-accent/50"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                        <Icon className="size-4" aria-hidden="true" />
                      </span>
                      <div>
                        <p className="text-sm font-medium">{label}</p>
                        <p className="text-xs text-muted-foreground">{description}</p>
                      </div>
                    </div>
                    {selected ? (
                      <Badge variant="default">Active</Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">Select</span>
                    )}
                  </button>
                );
              })}
            </CardContent>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Shield className="size-4 text-muted-foreground" aria-hidden="true" />
                  <CardTitle>Roles &amp; access</CardTitle>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary" className="capitalize">
                    Your role: {settings.currentRole}
                  </Badge>
                  {settings.platformOperator ? (
                    <Badge className="bg-primary/10 text-primary">Platform operator</Badge>
                  ) : null}
                </div>
              </div>
              <CardDescription>
                Read-only membership roster for {settings.merchant.name}.
                {settings.memberVisibility === "minimized"
                  ? " Peer contact details are minimized for viewer accounts."
                  : ""}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Member</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead>Joined (UTC)</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {settings.teamMembers.map((member) => (
                      <TableRow key={member.userId}>
                        <TableCell className="font-medium">
                          {member.displayName}
                          {member.isCurrentUser ? (
                            <Badge variant="outline" className="ml-2 text-[11px]">
                              You
                            </Badge>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {member.email ?? "Hidden for viewer role"}
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary" className="capitalize">
                            {member.role}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {formatUtcDate(member.joinedAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>Payment configuration (read-only)</CardTitle>
                <Badge
                  variant="outline"
                  className="border-warning/30 bg-warning/10 text-warning-foreground"
                >
                  Sandbox environment
                </Badge>
              </div>
              <CardDescription>
                Server-managed payment provider availability. Credentials, signing secrets, and
                infrastructure URLs are never exposed to the browser.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="overflow-x-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Provider</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Checkout</TableHead>
                      <TableHead>Reconciliation</TableHead>
                      <TableHead>Capabilities</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {settings.paymentConfiguration.providers.map((provider) => (
                      <TableRow key={provider.providerId}>
                        <TableCell className="font-medium">
                          {provider.label}
                          {provider.providerId ===
                          settings.paymentConfiguration.activeCheckoutProvider ? (
                            <Badge className="ml-2 bg-primary/10 text-primary">Active</Badge>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant="outline"
                            className={
                              provider.configured
                                ? "border-success/30 bg-success/10 text-success"
                                : "text-muted-foreground"
                            }
                          >
                            {provider.configured ? "Configured" : "Unconfigured"}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-sm">
                          {provider.availableForCheckout ? "Default for new links" : "Inactive"}
                        </TableCell>
                        <TableCell className="text-sm">
                          {provider.availableForReconciliation ? "Available" : "Unavailable"}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {[
                            provider.supportsWebhooks ? "Webhooks" : null,
                            provider.supportsFeeSync ? "Fee sync" : null,
                            !provider.supportsWebhooks && !provider.supportsFeeSync
                              ? "On-chain verification"
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <dl className="grid gap-4 rounded-lg border p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-xs text-muted-foreground">Sandbox crypto network</dt>
                  <dd className="mt-1 font-medium">
                    {settings.paymentConfiguration.crypto.networkName} (Chain{" "}
                    {settings.paymentConfiguration.crypto.chainId})
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Token</dt>
                  <dd className="mt-1 font-medium">
                    {settings.paymentConfiguration.crypto.tokenSymbol} ·{" "}
                    {settings.paymentConfiguration.crypto.tokenName}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Required confirmations</dt>
                  <dd className="mt-1 font-medium tabular-nums">
                    {settings.paymentConfiguration.crypto.requiredConfirmations} blocks
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Demo funding</dt>
                  <dd className="mt-1 font-medium">
                    {settings.paymentConfiguration.crypto.demoFundingEnabled
                      ? "Enabled"
                      : "Disabled"}
                  </dd>
                </div>
              </dl>
              <p className="text-xs text-muted-foreground">
                {settings.paymentConfiguration.crypto.disclosure}
              </p>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
