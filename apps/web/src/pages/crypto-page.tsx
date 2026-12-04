import type {
  CryptoOverviewQuery,
  CryptoPaymentItem,
  CryptoPaymentSourceFilter,
  PaymentStatus,
} from "@flowledger/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useWorkspace } from "@/components/layout/app-shell";
import { formatUtcDate, PaymentDetailDialog } from "@/components/payments/payment-detail-dialog";
import { CurrencyDisplay, MetricCard, PageHeader, PaymentStatusBadge } from "@/components/shared";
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
import { Input, Label } from "@/components/ui/form";
import { cryptoOverviewApi, cryptoOverviewQueryKeys } from "@/lib/api-client";
import { authenticatedRequest } from "@/lib/authenticated-request";

const statuses: PaymentStatus[] = ["pending", "processing", "succeeded", "failed", "expired"];
const sources: Array<{ value: CryptoPaymentSourceFilter; label: string }> = [
  { value: "all", label: "All crypto records" },
  { value: "local_crypto", label: "Local Anvil (mUSDC)" },
  { value: "sandbox", label: "Seeded sandbox" },
];

function shortHash(value: string): string {
  return value.length <= 16 ? value : `${value.slice(0, 10)}…${value.slice(-6)}`;
}

function formatStateLabel(value: string): string {
  return value.replaceAll("_", " ");
}

function confirmationBadgeClass(state: string | null): string {
  if (state === "confirmed") return "bg-success/10 text-success";
  if (state === "investigation_required" || state === "mismatched" || state === "orphaned") {
    return "bg-destructive/10 text-destructive";
  }
  if (state === "confirming" || state === "observed") return "bg-primary/10 text-primary";
  return "bg-muted text-muted-foreground";
}

function CopyHashButton({ txHash }: { txHash: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(txHash);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-7 px-2 font-mono text-xs"
      aria-label={`Copy transaction hash ${txHash}`}
      onClick={(event) => void copy(event)}
    >
      <span>{shortHash(txHash)}</span>
      {copied ? (
        <Check className="ml-1.5 size-3.5 text-success" aria-hidden="true" />
      ) : (
        <Copy className="ml-1.5 size-3.5 text-muted-foreground" aria-hidden="true" />
      )}
    </Button>
  );
}

export function CryptoPage() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const merchantId = membership?.merchant.id ?? "";
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("search") ?? "");
  const [selectedPaymentId, setSelectedPaymentId] = useState<string>();

  useEffect(() => {
    setSearch(params.get("search") ?? "");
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

  const statusValue = params.get("status");
  const status = statuses.find((value) => value === statusValue);
  const sourceValue = params.get("source");
  const source: CryptoPaymentSourceFilter =
    sourceValue === "local_crypto" || sourceValue === "sandbox" ? sourceValue : "all";
  const investigationOnly = params.get("investigationOnly") === "true";
  const requestedPage = Number(params.get("page") ?? 1);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;

  const query: Partial<CryptoOverviewQuery> = {
    ...(params.get("search") ? { search: params.get("search")! } : {}),
    ...(status ? { status: [status] } : {}),
    source,
    ...(investigationOnly ? { investigationOnly: true } : {}),
    page,
    pageSize: 20,
  };

  const overview = useQuery({
    queryKey: cryptoOverviewQueryKeys.overview(merchantId, query),
    queryFn: () =>
      authenticatedRequest(queryClient, () => cryptoOverviewApi.overview(merchantId, query)),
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

  const renderSourceBadge = (item: CryptoPaymentItem) =>
    item.isBlockchainBacked ? (
      <Badge variant="outline" className="border-primary/30 bg-primary/10 text-primary">
        Local Anvil mUSDC
      </Badge>
    ) : (
      <Badge variant="outline" className="text-muted-foreground">
        Seeded sandbox
      </Badge>
    );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Crypto"
        description="Merchant-scoped local blockchain (mUSDC) and sandbox crypto payment activity."
        action={
          <Badge
            variant="outline"
            className="border-warning/30 bg-warning/10 text-warning-foreground"
          >
            Sandbox · Non-custodial
          </Badge>
        }
      />

      {overview.isPending ? (
        <div className="space-y-4">
          <Skeleton className="h-28 rounded-xl" />
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Skeleton className="h-28 rounded-xl" />
            <Skeleton className="h-28 rounded-xl" />
            <Skeleton className="h-28 rounded-xl" />
            <Skeleton className="h-28 rounded-xl" />
          </div>
          <Skeleton className="h-72 rounded-xl" />
        </div>
      ) : overview.isError ? (
        <Card role="alert">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-6">
            <p className="text-sm">Crypto overview could not be loaded.</p>
            <Button variant="outline" onClick={() => void overview.refetch()}>
              <RefreshCw className="mr-2 size-4" aria-hidden="true" />
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base">Local sandbox network &amp; token</CardTitle>
                <div className="flex flex-wrap gap-2">
                  <Badge
                    variant="outline"
                    className={
                      overview.data.network.activeCheckoutProvider
                        ? "border-success/30 bg-success/10 text-success"
                        : overview.data.network.configured
                          ? "border-primary/30 bg-primary/10 text-primary"
                          : "text-muted-foreground"
                    }
                  >
                    {overview.data.network.activeCheckoutProvider
                      ? "Active checkout provider"
                      : overview.data.network.configured
                        ? "Configured for reconciliation"
                        : "Not configured for live checkout"}
                  </Badge>
                  <Badge variant="secondary">
                    Demo funding:{" "}
                    {overview.data.network.demoFundingEnabled ? "Enabled" : "Disabled"}
                  </Badge>
                </div>
              </div>
              <CardDescription>{overview.data.network.disclosure}</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <p className="text-xs text-muted-foreground">Network</p>
                <p className="mt-1 font-medium">
                  {overview.data.network.networkName} (Chain {overview.data.network.chainId})
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Token</p>
                <p className="mt-1 font-medium">
                  {overview.data.network.tokenSymbol} · {overview.data.network.tokenName} (
                  {overview.data.network.tokenDecimals} decimals)
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Required confirmations</p>
                <p className="mt-1 font-medium tabular-nums">
                  {overview.data.network.requiredConfirmations} blocks
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Custody model</p>
                <p className="mt-1 font-medium">Payment ledger only (no wallet custody)</p>
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard
              label="Confirmed crypto volume"
              amountMinor={overview.data.summary.confirmedVolumeMinor}
              trend="up"
              change={`${overview.data.summary.confirmedCount} confirmed · ${overview.data.summary.confirmedTokenDisplay} mUSDC settled`}
            />
            <MetricCard
              label="Pending & processing"
              value={String(
                overview.data.summary.pendingCount + overview.data.summary.processingCount,
              )}
              trend="neutral"
              change={
                <span>
                  <CurrencyDisplay amountMinor={overview.data.summary.pendingVolumeMinor} /> across{" "}
                  {overview.data.summary.pendingCount} pending,{" "}
                  {overview.data.summary.processingCount} processing
                </span>
              }
            />
            <MetricCard
              label="Reconciliation & investigation"
              value={String(overview.data.summary.investigationCount)}
              trend={overview.data.summary.investigationCount > 0 ? "down" : "neutral"}
              change={
                overview.data.summary.investigationCount > 0
                  ? "Requires reconciliation review"
                  : "No open investigation flags"
              }
            />
            <MetricCard
              label="Crypto payment sources"
              value={String(overview.data.summary.blockchainBackedCount)}
              trend="neutral"
              change={`On-chain mUSDC · ${overview.data.summary.seededSandboxCount} seeded sandbox`}
            />
          </div>

          <Card>
            <CardContent className="space-y-4 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <SlidersHorizontal className="size-4" aria-hidden="true" /> Filters
              </div>
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                <Label className="relative xl:col-span-2">
                  <span className="sr-only">Search crypto payments</span>
                  <Search
                    className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    className="pl-9"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Reference, customer, email, tx hash, or address"
                  />
                </Label>
                <label>
                  <span className="sr-only">Payment status</span>
                  <select
                    aria-label="Payment status"
                    value={status ?? ""}
                    onChange={(event) => updateParam("status", event.target.value)}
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
                  <span className="sr-only">Crypto source</span>
                  <select
                    aria-label="Crypto source"
                    value={source}
                    onChange={(event) =>
                      updateParam("source", event.target.value === "all" ? "" : event.target.value)
                    }
                    className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
                  >
                    {sources.map((entry) => (
                      <option key={entry.value} value={entry.value}>
                        {entry.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={investigationOnly}
                    onChange={(event) =>
                      updateParam("investigationOnly", event.target.checked ? "true" : "")
                    }
                    className="size-4 rounded border-input"
                  />
                  Only show payments needing reconciliation or investigation
                </label>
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

          <p className="text-sm text-muted-foreground" aria-live="polite">
            {overview.data.total.toLocaleString()} crypto{" "}
            {overview.data.total === 1 ? "payment" : "payments"}
          </p>

          {overview.data.items.length === 0 ? (
            <Card>
              <CardContent className="p-10 text-center text-sm text-muted-foreground">
                No crypto payments match the current filters for this merchant.
              </CardContent>
            </Card>
          ) : (
            <>
              <Card className="hidden overflow-hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Payment &amp; source</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Transaction hash</TableHead>
                      <TableHead>Confirmations</TableHead>
                      <TableHead>Session / chain state</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {overview.data.items.map((item) => (
                      <TableRow
                        key={item.id}
                        className="cursor-pointer"
                        onClick={() => setSelectedPaymentId(item.id)}
                      >
                        <TableCell>
                          <div className="space-y-1">
                            <button
                              type="button"
                              className="text-left font-medium hover:underline"
                              onClick={(event) => {
                                event.stopPropagation();
                                setSelectedPaymentId(item.id);
                              }}
                            >
                              {item.customerName ?? item.customerEmail ?? item.reference}
                            </button>
                            <p className="font-mono text-xs text-muted-foreground">
                              {item.reference}
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {renderSourceBadge(item)}
                              <span className="text-xs text-muted-foreground">
                                {formatUtcDate(item.createdAt)}
                              </span>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col items-start gap-1.5">
                            <PaymentStatusBadge status={item.status} />
                            {item.investigationRequired ? (
                              <Badge className="bg-destructive/10 text-destructive">
                                <AlertTriangle className="mr-1 size-3" aria-hidden="true" />
                                Investigation required
                              </Badge>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell>
                          {item.isBlockchainBacked && item.crypto ? (
                            item.crypto.txHash ? (
                              <CopyHashButton txHash={item.crypto.txHash} />
                            ) : (
                              <span className="text-xs text-muted-foreground">Not observed</span>
                            )
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              No chain transaction (seeded)
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {item.isBlockchainBacked && item.crypto ? (
                            <div className="space-y-1">
                              <span className="font-medium tabular-nums">
                                {item.crypto.confirmationsObserved}/
                                {item.crypto.requiredConfirmations}
                              </span>
                              {item.crypto.evidenceCount > 1 ? (
                                <span className="block text-xs text-muted-foreground">
                                  {item.crypto.evidenceCount} evidence logs
                                </span>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">Not applicable</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col items-start gap-1">
                            {item.isBlockchainBacked && item.crypto ? (
                              <Badge
                                className={confirmationBadgeClass(item.crypto.confirmationState)}
                              >
                                {item.crypto.confirmationState
                                  ? formatStateLabel(item.crypto.confirmationState)
                                  : "No evidence yet"}
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="text-muted-foreground">
                                Sandbox record
                              </Badge>
                            )}
                            {item.providerSessionStatus ? (
                              <span className="text-xs text-muted-foreground">
                                Session: {formatStateLabel(item.providerSessionStatus)}
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="font-medium">
                            <CurrencyDisplay
                              amountMinor={item.amountMinor}
                              currency={item.currency}
                            />
                          </div>
                          {item.isBlockchainBacked && item.crypto ? (
                            <span className="block text-xs text-muted-foreground tabular-nums">
                              {item.crypto.amountTokenDisplay} {item.crypto.tokenSymbol}
                            </span>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>

              <div className="grid gap-3 md:hidden">
                {overview.data.items.map((item) => (
                  <Card key={item.id}>
                    <CardContent className="space-y-3 p-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <button
                            type="button"
                            className="block truncate text-left font-medium hover:underline"
                            onClick={() => setSelectedPaymentId(item.id)}
                          >
                            {item.customerName ?? item.customerEmail ?? item.reference}
                          </button>
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {item.reference}
                          </p>
                        </div>
                        <div className="shrink-0 text-right">
                          <CurrencyDisplay
                            className="font-semibold"
                            amountMinor={item.amountMinor}
                            currency={item.currency}
                          />
                          {item.isBlockchainBacked && item.crypto ? (
                            <p className="text-xs text-muted-foreground tabular-nums">
                              {item.crypto.amountTokenDisplay} {item.crypto.tokenSymbol}
                            </p>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <PaymentStatusBadge status={item.status} />
                        {renderSourceBadge(item)}
                        {item.investigationRequired ? (
                          <Badge className="bg-destructive/10 text-destructive">
                            <ShieldAlert className="mr-1 size-3" aria-hidden="true" />
                            Investigation
                          </Badge>
                        ) : null}
                      </div>
                      {item.isBlockchainBacked && item.crypto ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs">
                          <span className="tabular-nums text-muted-foreground">
                            Confirmations: {item.crypto.confirmationsObserved}/
                            {item.crypto.requiredConfirmations}
                          </span>
                          {item.crypto.txHash ? (
                            <CopyHashButton txHash={item.crypto.txHash} />
                          ) : (
                            <span className="text-muted-foreground">Tx not observed</span>
                          )}
                        </div>
                      ) : (
                        <p className="border-t pt-2 text-xs text-muted-foreground">
                          Seeded sandbox crypto payment (no local blockchain intent)
                        </p>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="w-full"
                        onClick={() => setSelectedPaymentId(item.id)}
                      >
                        Inspect payment details
                      </Button>
                    </CardContent>
                  </Card>
                ))}
              </div>

              <nav
                aria-label="Crypto payment pages"
                className="flex items-center justify-between gap-3"
              >
                <Button
                  variant="outline"
                  disabled={page <= 1}
                  onClick={() => updateParam("page", String(page - 1))}
                >
                  <ChevronLeft className="mr-1 size-4" aria-hidden="true" />
                  Previous
                </Button>
                <span className="text-sm">
                  Page {overview.data.totalPages === 0 ? 0 : page} of {overview.data.totalPages}
                </span>
                <Button
                  variant="outline"
                  disabled={page >= overview.data.totalPages}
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

      <PaymentDetailDialog
        merchantId={merchantId}
        paymentId={selectedPaymentId}
        onClose={() => setSelectedPaymentId(undefined)}
      />
    </div>
  );
}
