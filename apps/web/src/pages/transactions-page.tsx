import type {
  PaymentListQuery,
  PaymentMethod,
  PaymentStatus,
  PaymentSummary,
} from "@flowledger/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, RefreshCw, Search, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useWorkspace } from "@/components/layout/app-shell";
import { CurrencyDisplay, PageHeader, PaymentStatusBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/data";
import { Card, CardContent, Skeleton } from "@/components/ui/display";
import { Input, Label } from "@/components/ui/form";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/overlays";
import { paymentQueryKeys, paymentsApi } from "@/lib/api-client";
import { authenticatedRequest } from "@/lib/authenticated-request";

const methodLabels: Record<PaymentMethod, string> = {
  card: "Card",
  bank_transfer: "Bank transfer",
  crypto: "Crypto",
  unselected: "Not selected",
};
const statuses: PaymentStatus[] = ["pending", "processing", "succeeded", "failed", "expired"];
const methods = Object.keys(methodLabels) as PaymentMethod[];

function utcDate(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value));
}

function TransactionDetails({
  merchantId,
  payment,
  onClose,
}: {
  merchantId: string;
  payment: PaymentSummary | undefined;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const paymentId = payment?.id ?? "";
  const detail = useQuery({
    queryKey: paymentQueryKeys.detail(merchantId, paymentId),
    queryFn: () =>
      authenticatedRequest(queryClient, () => paymentsApi.detail(merchantId, paymentId)),
    enabled: Boolean(paymentId),
  });
  const events = useQuery({
    queryKey: paymentQueryKeys.events(merchantId, paymentId),
    queryFn: () =>
      authenticatedRequest(queryClient, () => paymentsApi.events(merchantId, paymentId)),
    enabled: Boolean(paymentId),
  });
  const value = detail.data;
  return (
    <Dialog open={Boolean(payment)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogTitle className="pr-10 text-xl">Payment details</DialogTitle>
        <DialogDescription>Sandbox payment and status history in UTC.</DialogDescription>
        {detail.isPending ? (
          <div className="mt-6 space-y-3">
            <Skeleton className="h-20" />
            <Skeleton className="h-32" />
          </div>
        ) : detail.isError || !value ? (
          <p role="alert" className="mt-6 text-sm text-destructive">
            Payment details could not be loaded.
          </p>
        ) : (
          <div className="mt-6 space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="font-mono text-sm">{value.reference}</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {value.customerName ?? "No customer name"}
                </p>
              </div>
              <PaymentStatusBadge status={value.status} />
            </div>
            <dl className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
              {[
                [
                  "Amount",
                  <CurrencyDisplay amountMinor={value.amountMinor} currency={value.currency} />,
                ],
                [
                  "Processing fee",
                  value.feeStatus === "not_applicable" ? (
                    <span className="text-muted-foreground">Not applicable</span>
                  ) : value.feeMinor === null || value.feeStatus === "pending" ? (
                    <span className="text-muted-foreground">Pending reconciliation</span>
                  ) : (
                    <CurrencyDisplay amountMinor={value.feeMinor} currency={value.currency} />
                  ),
                ],
                [
                  "Net amount",
                  value.feeStatus === "not_applicable" ? (
                    <CurrencyDisplay amountMinor={value.amountMinor} currency={value.currency} />
                  ) : value.netAmountMinor === null || value.feeStatus === "pending" ? (
                    <span className="text-muted-foreground">Pending reconciliation</span>
                  ) : (
                    <CurrencyDisplay amountMinor={value.netAmountMinor} currency={value.currency} />
                  ),
                ],
                ["Method", methodLabels[value.paymentMethod]],
                [
                  "Provider",
                  value.provider === "local_simulator"
                    ? "Local simulator (fictional)"
                    : value.provider === "stripe_test"
                      ? "Stripe test mode"
                      : value.provider === "local_crypto"
                        ? "Local crypto (mUSDC)"
                        : value.provider,
                ],
                ["Customer email", value.customerEmail ?? "Not provided"],
                ["Created", utcDate(value.createdAt)],
                ["Completed", value.succeededAt ? utcDate(value.succeededAt) : "Not completed"],
                ...(value.crypto
                  ? ([
                      ["Network", value.crypto.networkName],
                      ["Chain ID", value.crypto.chainId],
                      ["Token", `${value.crypto.amountTokenDisplay} ${value.crypto.tokenSymbol}`],
                      [
                        "Confirmations",
                        `${value.crypto.confirmationsObserved}/${value.crypto.requiredConfirmations}`,
                      ],
                      [
                        "Chain status",
                        value.crypto.confirmationState?.replaceAll("_", " ") ?? "No evidence yet",
                      ],
                      [
                        "Investigation required",
                        value.crypto.confirmationState === "investigation_required" ? "Yes" : "No",
                      ],
                      ["Transaction hash", value.crypto.txHash ?? "Not observed"],
                      [
                        "Evidence observed",
                        value.crypto.observedAt ? utcDate(value.crypto.observedAt) : "Not observed",
                      ],
                      [
                        "Evidence confirmed",
                        value.crypto.confirmedAt
                          ? utcDate(value.crypto.confirmedAt)
                          : "Not confirmed",
                      ],
                      ...(value.crypto.diagnosticCode
                        ? ([["Investigation code", value.crypto.diagnosticCode]] as const)
                        : []),
                    ] as const)
                  : []),
              ].map(([label, content]) => (
                <div key={String(label)}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 break-words text-sm font-medium">{content}</dd>
                </div>
              ))}
            </dl>
            <section aria-labelledby="payment-history-heading">
              <h3 id="payment-history-heading" className="font-semibold">
                Status history
              </h3>
              {events.isError ? (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  Payment history could not be loaded.
                </p>
              ) : (
                <ol className="mt-3 space-y-3 border-l pl-5">
                  {(events.data ?? []).map((event) => (
                    <li key={event.id} className="relative text-sm">
                      <span
                        className="absolute -left-[1.55rem] top-1 size-2 rounded-full bg-primary"
                        aria-hidden="true"
                      />
                      <p className="font-medium">{event.newStatus.replace("_", " ")}</p>
                      <time className="text-xs text-muted-foreground">
                        {utcDate(event.createdAt)}
                      </time>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function TransactionsPage() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const merchantId = membership?.merchant.id ?? "";
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("search") ?? "");
  const [selected, setSelected] = useState<PaymentSummary>();

  useEffect(() => {
    setSearch(params.get("search") ?? "");
    setSelected(undefined);
  }, [merchantId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (search.trim()) next.set("search", search.trim());
          else next.delete("search");
          next.delete("page");
          return next;
        },
        { replace: true },
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search, setParams]);

  const statusValue = params.get("status");
  const methodValue = params.get("paymentMethod");
  const status = statuses.find((value) => value === statusValue);
  const paymentMethod = methods.find((value) => value === methodValue);
  const requestedPage = Number(params.get("page") ?? 1);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const query: PaymentListQuery = {
    ...(params.get("search") ? { search: params.get("search")! } : {}),
    ...(status ? { status: [status] } : {}),
    ...(paymentMethod ? { paymentMethod: [paymentMethod] } : {}),
    ...(params.get("start") && params.get("end")
      ? { start: params.get("start")!, end: params.get("end")! }
      : {}),
    currency: "USD",
    sort: params.get("sort") === "amount" ? "amount" : "created_at",
    direction: params.get("direction") === "asc" ? "asc" : "desc",
    page,
    pageSize: 25,
  };
  const payments = useQuery({
    queryKey: paymentQueryKeys.list(merchantId, query),
    queryFn: () => authenticatedRequest(queryClient, () => paymentsApi.list(merchantId, query)),
    enabled: Boolean(merchantId),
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

  return (
    <div className="space-y-6">
      <PageHeader
        title="Transactions"
        description="Search and inspect merchant-scoped sandbox payments."
      />
      <Card>
        <CardContent className="space-y-4 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <SlidersHorizontal className="size-4" aria-hidden="true" /> Filters
          </div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
            <Label className="relative xl:col-span-2">
              <span className="sr-only">Search transactions</span>
              <Search
                className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                className="pl-9"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Reference, customer, or email"
              />
            </Label>
            <label>
              <span className="sr-only">Status</span>
              <select
                aria-label="Status"
                value={status ?? ""}
                onChange={(event) => update("status", event.target.value)}
                className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="">All statuses</option>
                {statuses.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="sr-only">Payment method</span>
              <select
                aria-label="Payment method"
                value={paymentMethod ?? ""}
                onChange={(event) => update("paymentMethod", event.target.value)}
                className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="">All methods</option>
                {Object.entries(methodLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="sr-only">Sort transactions</span>
              <select
                aria-label="Sort transactions"
                value={`${query.sort}:${query.direction}`}
                onChange={(event) => {
                  const [sort, direction] = event.target.value.split(":");
                  setParams((current) => {
                    const next = new URLSearchParams(current);
                    next.set("sort", sort!);
                    next.set("direction", direction!);
                    next.delete("page");
                    return next;
                  });
                }}
                className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="created_at:desc">Newest first</option>
                <option value="created_at:asc">Oldest first</option>
                <option value="amount:desc">Highest amount</option>
                <option value="amount:asc">Lowest amount</option>
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <Label>
              From
              <Input
                type="date"
                value={params.get("start") ?? ""}
                onChange={(event) => update("start", event.target.value)}
              />
            </Label>
            <Label>
              To
              <Input
                type="date"
                value={params.get("end") ?? ""}
                onChange={(event) => update("end", event.target.value)}
              />
            </Label>
            <Button
              variant="ghost"
              onClick={() => {
                setSearch("");
                setParams({});
              }}
            >
              Clear filters
            </Button>
          </div>
        </CardContent>
      </Card>

      {payments.isPending ? (
        <Skeleton className="h-80 rounded-xl" />
      ) : payments.isError ? (
        <Card role="alert">
          <CardContent className="flex items-center justify-between gap-3 p-6">
            <p>Transactions could not be loaded.</p>
            <Button variant="outline" onClick={() => void payments.refetch()}>
              <RefreshCw className="mr-2 size-4" />
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {payments.data.total.toLocaleString()} transactions
          </p>
          <Card className="hidden overflow-hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Reference or customer</TableHead>
                  <TableHead>Method</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.data.items.map((payment) => (
                  <TableRow
                    key={payment.id}
                    className="cursor-pointer"
                    onClick={() => setSelected(payment)}
                  >
                    <TableCell>
                      <button
                        className="text-left font-medium hover:underline"
                        onClick={() => setSelected(payment)}
                      >
                        {payment.customerName ?? payment.reference}
                        <span className="block font-mono text-xs text-muted-foreground">
                          {payment.reference}
                        </span>
                      </button>
                    </TableCell>
                    <TableCell>{methodLabels[payment.paymentMethod]}</TableCell>
                    <TableCell>
                      <PaymentStatusBadge status={payment.status} />
                    </TableCell>
                    <TableCell>{utcDate(payment.createdAt)}</TableCell>
                    <TableCell className="text-right font-medium">
                      <CurrencyDisplay
                        amountMinor={payment.amountMinor}
                        currency={payment.currency}
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <div className="grid gap-3 md:hidden">
            {payments.data.items.map((payment) => (
              <button
                key={payment.id}
                onClick={() => setSelected(payment)}
                className="min-h-24 rounded-xl border bg-card p-4 text-left shadow-card"
              >
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block truncate font-medium">
                      {payment.customerName ?? payment.reference}
                    </span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {payment.reference}
                    </span>
                  </span>
                  <CurrencyDisplay
                    className="shrink-0 font-semibold"
                    amountMinor={payment.amountMinor}
                    currency={payment.currency}
                  />
                </span>
                <span className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                  <span>{methodLabels[payment.paymentMethod]}</span>
                  <PaymentStatusBadge status={payment.status} />
                </span>
              </button>
            ))}
          </div>
          {payments.data.items.length === 0 ? (
            <Card>
              <CardContent className="p-10 text-center text-sm text-muted-foreground">
                No transactions match these filters.
              </CardContent>
            </Card>
          ) : null}
          <nav aria-label="Transaction pages" className="flex items-center justify-between gap-3">
            <Button
              variant="outline"
              disabled={query.page <= 1}
              onClick={() => update("page", String(query.page - 1))}
            >
              <ChevronLeft className="mr-1 size-4" />
              Previous
            </Button>
            <span className="text-sm">
              Page {payments.data.totalPages === 0 ? 0 : query.page} of {payments.data.totalPages}
            </span>
            <Button
              variant="outline"
              disabled={query.page >= payments.data.totalPages}
              onClick={() => update("page", String(query.page + 1))}
            >
              Next
              <ChevronRight className="ml-1 size-4" />
            </Button>
          </nav>
        </>
      )}
      <TransactionDetails
        merchantId={merchantId}
        payment={selected}
        onClose={() => setSelected(undefined)}
      />
    </div>
  );
}
