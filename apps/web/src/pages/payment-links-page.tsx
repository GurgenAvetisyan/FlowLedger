import { zodResolver } from "@hookform/resolvers/zod";
import type {
  PaymentLinkEffectiveStatus,
  PaymentLinkListQuery,
  PaymentLinkSummary,
} from "@flowledger/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Link2, Plus, RefreshCw, Search } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { useSearchParams } from "react-router-dom";
import { z } from "zod";
import { useWorkspace } from "@/components/layout/app-shell";
import { CurrencyDisplay, PageHeader } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Badge, Card, CardContent, CardHeader, CardTitle, Skeleton } from "@/components/ui/display";
import { FieldError, Input, Label } from "@/components/ui/form";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/overlays";
import { authenticatedRequest } from "@/lib/authenticated-request";
import { paymentLinkQueryKeys, paymentLinksApi } from "@/lib/api-client";

const formSchema = z.object({
  title: z.string().trim().min(1, "Enter a payment title").max(120),
  description: z.string().trim().max(500).optional(),
  amount: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/, "Enter a valid USD amount")
    .refine((value) => {
      try {
        const minor = BigInt(decimalAmountToMinor(value));
        return minor >= 100n && minor <= 100_000_000n;
      } catch {
        return false;
      }
    }, "Amount must be between $1.00 and $1,000,000.00"),
  expiresAt: z.string().optional(),
});

type FormValues = z.infer<typeof formSchema>;

export function decimalAmountToMinor(value: string): string {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error("Invalid decimal amount");
  return (BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0") || "0")).toString();
}

function statusBadge(status: PaymentLinkEffectiveStatus) {
  const styles: Record<PaymentLinkEffectiveStatus, string> = {
    active: "bg-success/10 text-success",
    deactivated: "bg-muted text-muted-foreground",
    expired: "bg-warning/10 text-warning-foreground",
  };
  return <Badge className={styles[status]}>{status[0]!.toUpperCase() + status.slice(1)}</Badge>;
}

function paymentUrl(token: string): string {
  return `${window.location.origin}/pay/${token}`;
}

export function PaymentLinksPage() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const merchantId = membership?.merchant.id ?? "";
  const canMutate = membership?.role === "owner" || membership?.role === "admin";
  const [params, setParams] = useSearchParams();
  const [createOpen, setCreateOpen] = useState(false);
  const [createdLink, setCreatedLink] = useState<PaymentLinkSummary>();
  const [copiedId, setCopiedId] = useState<string>();
  const [deactivating, setDeactivating] = useState<PaymentLinkSummary>();
  const requestedPage = Number(params.get("page") ?? 1);
  const statusValue = params.get("status");
  const status = ["active", "deactivated", "expired"].includes(statusValue ?? "")
    ? (statusValue as PaymentLinkEffectiveStatus)
    : undefined;
  const query: PaymentLinkListQuery = {
    ...(params.get("search") ? { search: params.get("search")! } : {}),
    ...(status ? { status } : {}),
    page: Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1,
    pageSize: 20,
  };
  const links = useQuery({
    queryKey: paymentLinkQueryKeys.list(merchantId, query),
    queryFn: () => authenticatedRequest(queryClient, () => paymentLinksApi.list(merchantId, query)),
    enabled: Boolean(merchantId),
  });
  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { title: "", description: "", amount: "", expiresAt: "" },
  });
  const createLink = useMutation({
    mutationFn: (values: FormValues) =>
      authenticatedRequest(queryClient, () =>
        paymentLinksApi.create(merchantId, {
          title: values.title.trim(),
          description: values.description?.trim() || null,
          amountMinor: decimalAmountToMinor(values.amount),
          currency: "USD",
          expiresAt: values.expiresAt ? new Date(values.expiresAt).toISOString() : null,
        }),
      ),
    onSuccess: (link) => {
      setCreatedLink(link);
      form.reset();
      void queryClient.invalidateQueries({ queryKey: paymentLinkQueryKeys.all });
    },
  });
  const deactivate = useMutation({
    mutationFn: (linkId: string) =>
      authenticatedRequest(queryClient, () => paymentLinksApi.deactivate(merchantId, linkId)),
    onSuccess: () => {
      setDeactivating(undefined);
      void queryClient.invalidateQueries({ queryKey: paymentLinkQueryKeys.all });
    },
  });
  const update = (key: string, value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value) next.set(key, value);
      else next.delete(key);
      if (key !== "page") next.delete("page");
      return next;
    });
  };
  const copy = async (link: PaymentLinkSummary) => {
    await navigator.clipboard.writeText(paymentUrl(link.publicToken));
    setCopiedId(link.id);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payment links"
        description="Create reusable fixed-amount sandbox checkout links."
        action={
          canMutate ? (
            <Button
              onClick={() => {
                setCreatedLink(undefined);
                setCreateOpen(true);
              }}
            >
              <Plus className="mr-2 size-4" aria-hidden="true" />
              Create payment link
            </Button>
          ) : undefined
        }
      />

      <Card>
        <CardContent className="grid gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
          <label className="relative">
            <span className="sr-only">Search payment links</span>
            <Search
              className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              className="pl-9"
              placeholder="Search title or reference"
              value={params.get("search") ?? ""}
              onChange={(event) => update("search", event.target.value)}
            />
          </label>
          <label>
            <span className="sr-only">Payment link status</span>
            <select
              aria-label="Payment link status"
              value={status ?? ""}
              onChange={(event) => update("status", event.target.value)}
              className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
            >
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="deactivated">Deactivated</option>
              <option value="expired">Expired</option>
            </select>
          </label>
        </CardContent>
      </Card>

      {links.isPending ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }, (_, index) => (
            <Skeleton key={index} className="h-56 rounded-xl" />
          ))}
        </div>
      ) : links.isError ? (
        <Card role="alert">
          <CardContent className="flex items-center justify-between gap-3 p-6">
            <p>Payment links could not be loaded.</p>
            <Button variant="outline" onClick={() => void links.refetch()}>
              <RefreshCw className="mr-2 size-4" aria-hidden="true" /> Retry
            </Button>
          </CardContent>
        </Card>
      ) : links.data.items.length === 0 ? (
        <Card>
          <CardContent className="grid min-h-48 place-items-center p-8 text-center">
            <div>
              <Link2 className="mx-auto size-8 text-muted-foreground" aria-hidden="true" />
              <p className="mt-3 font-medium">No payment links found</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {canMutate
                  ? "Create a fixed-amount sandbox link to get started."
                  : "No links are available for this merchant."}
              </p>
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {links.data.total.toLocaleString()} payment links
          </p>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {links.data.items.map((link) => (
              <Card key={link.id}>
                <CardHeader>
                  <div className="flex items-start justify-between gap-3">
                    <CardTitle className="min-w-0 truncate">{link.title}</CardTitle>
                    {statusBadge(link.status)}
                  </div>
                  <p className="font-mono text-xs text-muted-foreground">{link.reference}</p>
                </CardHeader>
                <CardContent className="space-y-4">
                  <CurrencyDisplay
                    className="text-xl font-semibold"
                    amountMinor={link.amountMinor}
                    currency={link.currency}
                  />
                  <dl className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <dt className="text-muted-foreground">Created</dt>
                      <dd>{new Date(link.createdAt).toLocaleDateString()}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Expires</dt>
                      <dd>
                        {link.expiresAt ? new Date(link.expiresAt).toLocaleDateString() : "Never"}
                      </dd>
                    </div>
                  </dl>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => void copy(link)}>
                      {copiedId === link.id ? (
                        <Check className="mr-1 size-4" />
                      ) : (
                        <Copy className="mr-1 size-4" />
                      )}
                      {copiedId === link.id ? "Copied" : "Copy URL"}
                    </Button>
                    <Button asChild variant="outline" size="sm">
                      <a href={`/pay/${link.publicToken}`} target="_blank" rel="noreferrer">
                        <ExternalLink className="mr-1 size-4" /> Open checkout
                      </a>
                    </Button>
                    {canMutate && link.status === "active" ? (
                      <Button variant="ghost" size="sm" onClick={() => setDeactivating(link)}>
                        Deactivate
                      </Button>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
          <nav aria-label="Payment link pages" className="flex items-center justify-between">
            <Button
              variant="outline"
              disabled={query.page <= 1}
              onClick={() => update("page", String(query.page - 1))}
            >
              Previous
            </Button>
            <span className="text-sm">
              Page {links.data.totalPages === 0 ? 0 : query.page} of {links.data.totalPages}
            </span>
            <Button
              variant="outline"
              disabled={query.page >= links.data.totalPages}
              onClick={() => update("page", String(query.page + 1))}
            >
              Next
            </Button>
          </nav>
        </>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogTitle>Create payment link</DialogTitle>
          <DialogDescription>
            Set a fixed sandbox amount. No external payment processor is connected.
          </DialogDescription>
          {createdLink ? (
            <div className="mt-6 space-y-4">
              <p className="font-medium">Payment link created</p>
              <Input
                readOnly
                value={paymentUrl(createdLink.publicToken)}
                aria-label="Public checkout URL"
              />
              <div className="flex gap-2">
                <Button onClick={() => void copy(createdLink)}>
                  <Copy className="mr-2 size-4" />
                  Copy link
                </Button>
                <Button asChild variant="outline">
                  <a href={`/pay/${createdLink.publicToken}`} target="_blank" rel="noreferrer">
                    Open checkout
                  </a>
                </Button>
              </div>
            </div>
          ) : (
            <form
              className="mt-6 space-y-4"
              onSubmit={form.handleSubmit((values) => createLink.mutate(values))}
            >
              <div>
                <Label htmlFor="link-title">Payment title</Label>
                <Input
                  id="link-title"
                  {...form.register("title")}
                  aria-invalid={Boolean(form.formState.errors.title)}
                />
                {form.formState.errors.title ? (
                  <FieldError>{form.formState.errors.title.message}</FieldError>
                ) : null}
              </div>
              <div>
                <Label htmlFor="link-description">Description</Label>
                <textarea
                  id="link-description"
                  {...form.register("description")}
                  className="min-h-24 w-full rounded-lg border border-input bg-background p-3 text-sm"
                />
                {form.formState.errors.description ? (
                  <FieldError>{form.formState.errors.description.message}</FieldError>
                ) : null}
              </div>
              <div>
                <Label htmlFor="link-amount">USD amount</Label>
                <Input
                  id="link-amount"
                  inputMode="decimal"
                  placeholder="25.00"
                  {...form.register("amount")}
                  aria-invalid={Boolean(form.formState.errors.amount)}
                />
                {form.formState.errors.amount ? (
                  <FieldError>{form.formState.errors.amount.message}</FieldError>
                ) : null}
              </div>
              <div>
                <Label htmlFor="link-expiration">Expiration (optional)</Label>
                <Input id="link-expiration" type="datetime-local" {...form.register("expiresAt")} />
              </div>
              {createLink.isError ? (
                <FieldError>Payment link could not be created.</FieldError>
              ) : null}
              <Button type="submit" disabled={createLink.isPending}>
                {createLink.isPending ? "Creating…" : "Create payment link"}
              </Button>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(deactivating)}
        onOpenChange={(open) => !open && setDeactivating(undefined)}
      >
        <DialogContent>
          <DialogTitle>Deactivate payment link?</DialogTitle>
          <DialogDescription>
            New checkouts will be blocked. Existing checkout sessions and payments remain available.
          </DialogDescription>
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeactivating(undefined)}>
              Cancel
            </Button>
            <Button
              disabled={deactivate.isPending}
              onClick={() => deactivating && deactivate.mutate(deactivating.id)}
            >
              {deactivate.isPending ? "Deactivating…" : "Deactivate link"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
