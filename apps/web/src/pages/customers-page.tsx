import type { CustomerListQuery, CustomerSort, CustomerSummary } from "@flowledger/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Users,
} from "lucide-react";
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
import { Badge, Card, CardContent, Skeleton } from "@/components/ui/display";
import { Input, Label } from "@/components/ui/form";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/overlays";
import { customersApi, customersQueryKeys } from "@/lib/api-client";
import { authenticatedRequest } from "@/lib/authenticated-request";

function CustomerDetailDialog({
  merchantId,
  customer,
  onClose,
  onSelectPayment,
}: {
  merchantId: string;
  customer: CustomerSummary | undefined;
  onClose: () => void;
  onSelectPayment: (paymentId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [historyPage, setHistoryPage] = useState(1);
  const email = customer?.email ?? "";

  useEffect(() => {
    setHistoryPage(1);
  }, [email, merchantId]);

  const detail = useQuery({
    queryKey: customersQueryKeys.detail(merchantId, { email, page: historyPage, pageSize: 10 }),
    queryFn: () =>
      authenticatedRequest(queryClient, () =>
        customersApi.detail(merchantId, { email, page: historyPage, pageSize: 10 }),
      ),
    enabled: Boolean(merchantId && email),
  });

  const data = detail.data;

  return (
    <Dialog open={Boolean(customer)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogTitle className="pr-10 text-xl">
          {data?.customer.name ?? customer?.name ?? "Customer details"}
        </DialogTitle>
        <DialogDescription>{email}</DialogDescription>

        {detail.isPending ? (
          <div className="mt-6 space-y-3">
            <Skeleton className="h-24" />
            <Skeleton className="h-44" />
          </div>
        ) : detail.isError || !data ? (
          <div role="alert" className="mt-6 flex items-center justify-between gap-3">
            <p className="text-sm text-destructive">Customer details could not be loaded.</p>
            <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="mt-6 space-y-6">
            <dl className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <dt className="text-xs text-muted-foreground">Confirmed volume</dt>
                <dd className="mt-1 text-base font-semibold">
                  <CurrencyDisplay
                    amountMinor={data.customer.confirmedVolumeMinor}
                    currency={data.customer.currency}
                  />
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Payments</dt>
                <dd className="mt-1 text-base font-semibold tabular-nums">
                  {data.customer.confirmedPaymentCount} / {data.customer.totalPaymentCount}{" "}
                  confirmed
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">First payment (UTC)</dt>
                <dd className="mt-1 text-sm font-medium">
                  {formatUtcDate(data.customer.firstPaymentAt)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Last payment (UTC)</dt>
                <dd className="mt-1 text-sm font-medium">
                  {formatUtcDate(data.customer.lastPaymentAt)}
                </dd>
              </div>
            </dl>

            <section aria-labelledby="customer-payment-history-heading" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 id="customer-payment-history-heading" className="font-semibold">
                  Payment history
                </h3>
                <span className="text-xs text-muted-foreground">
                  {data.payments.total} total {data.payments.total === 1 ? "payment" : "payments"}
                </span>
              </div>

              <div className="overflow-x-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Reference</TableHead>
                      <TableHead>Method</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Created (UTC)</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.payments.items.map((payment) => (
                      <TableRow
                        key={payment.id}
                        className="cursor-pointer"
                        onClick={() => onSelectPayment(payment.id)}
                      >
                        <TableCell>
                          <button
                            type="button"
                            className="font-mono text-xs font-medium hover:underline"
                            onClick={(event) => {
                              event.stopPropagation();
                              onSelectPayment(payment.id);
                            }}
                          >
                            {payment.reference}
                          </button>
                        </TableCell>
                        <TableCell className="text-xs">
                          {paymentMethodLabels[payment.paymentMethod]}
                        </TableCell>
                        <TableCell>
                          <PaymentStatusBadge status={payment.status} />
                        </TableCell>
                        <TableCell className="text-xs">
                          {formatUtcDate(payment.createdAt)}
                        </TableCell>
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
              </div>

              {data.payments.totalPages > 1 ? (
                <nav
                  aria-label="Customer payment history pages"
                  className="flex items-center justify-between gap-3 pt-1"
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={historyPage <= 1}
                    onClick={() => setHistoryPage((current) => Math.max(1, current - 1))}
                  >
                    <ChevronLeft className="mr-1 size-4" aria-hidden="true" />
                    Previous
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    Page {historyPage} of {data.payments.totalPages}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={historyPage >= data.payments.totalPages}
                    onClick={() =>
                      setHistoryPage((current) => Math.min(data.payments.totalPages, current + 1))
                    }
                  >
                    Next
                    <ChevronRight className="ml-1 size-4" aria-hidden="true" />
                  </Button>
                </nav>
              ) : null}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function CustomersPage() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const merchantId = membership?.merchant.id ?? "";
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("search") ?? "");
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerSummary>();
  const [selectedPaymentId, setSelectedPaymentId] = useState<string>();

  useEffect(() => {
    setSearch(params.get("search") ?? "");
    setSelectedCustomer(undefined);
    setSelectedPaymentId(undefined);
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

  const sortParam = params.get("sort");
  const sort: CustomerSort =
    sortParam === "confirmed_volume" || sortParam === "payment_count" || sortParam === "email"
      ? sortParam
      : "last_payment_at";
  const direction = params.get("direction") === "asc" ? "asc" : "desc";
  const requestedPage = Number(params.get("page") ?? 1);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;

  const query: Partial<CustomerListQuery> = {
    ...(params.get("search") ? { search: params.get("search")! } : {}),
    sort,
    direction,
    page,
    pageSize: 20,
  };

  const customers = useQuery({
    queryKey: customersQueryKeys.list(merchantId, query),
    queryFn: () => authenticatedRequest(queryClient, () => customersApi.list(merchantId, query)),
    enabled: Boolean(merchantId),
  });

  const updateParam = (key: string, value: string) => {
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
        title="Customers"
        description="Merchant-scoped customer directory grouped from checkout payment records."
      />

      <Card>
        <CardContent className="space-y-4 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <SlidersHorizontal className="size-4" aria-hidden="true" /> Search &amp; sort
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <Label className="relative md:col-span-2">
              <span className="sr-only">Search customers</span>
              <Search
                className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                className="pl-9"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by customer name or email"
              />
            </Label>
            <label>
              <span className="sr-only">Sort customers</span>
              <select
                aria-label="Sort customers"
                value={`${sort}:${direction}`}
                onChange={(event) => {
                  const [nextSort, nextDirection] = event.target.value.split(":");
                  setParams((current) => {
                    const next = new URLSearchParams(current);
                    next.set("sort", nextSort!);
                    next.set("direction", nextDirection!);
                    next.delete("page");
                    return next;
                  });
                }}
                className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="last_payment_at:desc">Most recent payment</option>
                <option value="last_payment_at:asc">Oldest payment</option>
                <option value="confirmed_volume:desc">Highest confirmed volume</option>
                <option value="confirmed_volume:asc">Lowest confirmed volume</option>
                <option value="payment_count:desc">Most payments</option>
                <option value="email:asc">Email A–Z</option>
              </select>
            </label>
          </div>
          {params.toString() ? (
            <div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setParams({});
                }}
              >
                Clear filters
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {customers.isPending ? (
        <Skeleton className="h-80 rounded-xl" />
      ) : customers.isError ? (
        <Card role="alert">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-6">
            <p className="text-sm">Customers could not be loaded.</p>
            <Button variant="outline" onClick={() => void customers.refetch()}>
              <RefreshCw className="mr-2 size-4" aria-hidden="true" />
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {customers.data.total.toLocaleString()}{" "}
              {customers.data.total === 1 ? "customer" : "customers"}
            </p>
            {customers.data.anonymousPaymentCount > 0 ? (
              <Badge variant="outline" className="text-muted-foreground">
                {customers.data.anonymousPaymentCount.toLocaleString()} anonymous{" "}
                {customers.data.anonymousPaymentCount === 1 ? "payment" : "payments"} without email
              </Badge>
            ) : null}
          </div>

          {customers.data.items.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center justify-center p-10 text-center">
                <span className="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
                  <Users className="size-5" aria-hidden="true" />
                </span>
                <p className="mt-3 text-sm font-medium">No customers found</p>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">
                  {customers.data.anonymousPaymentCount > 0 && !params.get("search")
                    ? `This merchant has ${customers.data.anonymousPaymentCount} anonymous checkout payments with no email address recorded.`
                    : "Customers appear automatically once checkout payments include a customer email."}
                </p>
              </CardContent>
            </Card>
          ) : (
            <>
              <Card className="hidden overflow-hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Customer</TableHead>
                      <TableHead className="text-right">Confirmed volume</TableHead>
                      <TableHead className="text-right">Payments</TableHead>
                      <TableHead>Last payment (UTC)</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {customers.data.items.map((customer) => (
                      <TableRow
                        key={customer.email}
                        className="cursor-pointer"
                        onClick={() => setSelectedCustomer(customer)}
                      >
                        <TableCell>
                          <button
                            type="button"
                            className="text-left font-medium hover:underline"
                            onClick={(event) => {
                              event.stopPropagation();
                              setSelectedCustomer(customer);
                            }}
                          >
                            {customer.name ?? "Unnamed customer"}
                            <span className="block text-xs font-normal text-muted-foreground">
                              {customer.email}
                            </span>
                          </button>
                        </TableCell>
                        <TableCell className="text-right font-medium">
                          <CurrencyDisplay
                            amountMinor={customer.confirmedVolumeMinor}
                            currency={customer.currency}
                          />
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          <span className="font-medium">{customer.confirmedPaymentCount}</span>
                          <span className="text-muted-foreground">
                            {" "}
                            / {customer.totalPaymentCount}
                          </span>
                        </TableCell>
                        <TableCell>{formatUtcDate(customer.lastPaymentAt)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>

              <div className="grid gap-3 md:hidden">
                {customers.data.items.map((customer) => (
                  <button
                    key={customer.email}
                    type="button"
                    onClick={() => setSelectedCustomer(customer)}
                    className="rounded-xl border bg-card p-4 text-left shadow-card"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-medium">
                          {customer.name ?? "Unnamed customer"}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">{customer.email}</p>
                      </div>
                      <CurrencyDisplay
                        className="shrink-0 font-semibold"
                        amountMinor={customer.confirmedVolumeMinor}
                        currency={customer.currency}
                      />
                    </div>
                    <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {customer.confirmedPaymentCount}/{customer.totalPaymentCount} confirmed
                      </span>
                      <span>{formatUtcDate(customer.lastPaymentAt)}</span>
                    </div>
                  </button>
                ))}
              </div>

              <nav aria-label="Customer pages" className="flex items-center justify-between gap-3">
                <Button
                  variant="outline"
                  disabled={page <= 1}
                  onClick={() => updateParam("page", String(page - 1))}
                >
                  <ChevronLeft className="mr-1 size-4" aria-hidden="true" />
                  Previous
                </Button>
                <span className="text-sm">
                  Page {customers.data.totalPages === 0 ? 0 : page} of {customers.data.totalPages}
                </span>
                <Button
                  variant="outline"
                  disabled={page >= customers.data.totalPages}
                  onClick={() => updateParam("page", String(page + 1))}
                >
                  Next
                  <ChevronRight className="ml-1 size-4" aria-hidden="true" />
                </Button>
              </nav>
            </>
          )}
        </>
      )}

      <CustomerDetailDialog
        merchantId={merchantId}
        customer={selectedCustomer}
        onClose={() => setSelectedCustomer(undefined)}
        onSelectPayment={(paymentId) => setSelectedPaymentId(paymentId)}
      />

      <PaymentDetailDialog
        merchantId={merchantId}
        paymentId={selectedPaymentId}
        onClose={() => setSelectedPaymentId(undefined)}
      />
    </div>
  );
}
