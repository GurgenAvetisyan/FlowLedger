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
import {
  formatUtcDate,
  PaymentDetailDialog,
  paymentMethodLabels,
} from "@/components/payments/payment-detail-dialog";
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
import { paymentQueryKeys, paymentsApi } from "@/lib/api-client";
import { authenticatedRequest } from "@/lib/authenticated-request";

const methodLabels = paymentMethodLabels;
const statuses: PaymentStatus[] = ["pending", "processing", "succeeded", "failed", "expired"];
const methods = Object.keys(methodLabels) as PaymentMethod[];
const utcDate = formatUtcDate;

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
      <PaymentDetailDialog
        merchantId={merchantId}
        paymentId={selected?.id}
        onClose={() => setSelected(undefined)}
      />
    </div>
  );
}
