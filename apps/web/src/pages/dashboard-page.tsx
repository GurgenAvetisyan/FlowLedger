import type { DashboardPreset, PaymentMethod } from "@flowledger/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useWorkspace } from "@/components/layout/app-shell";
import { MetricCard, PageHeader, CurrencyDisplay, PaymentStatusBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from "@/components/ui/display";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/data";
import { RevenueChart } from "@/components/dashboard/revenue-chart";
import { paymentQueryKeys, paymentsApi } from "@/lib/api-client";
import { authenticatedRequest } from "@/lib/authenticated-request";

const methodLabels: Record<PaymentMethod, string> = {
  card: "Card",
  bank_transfer: "Bank transfer",
  crypto: "Crypto",
  unselected: "Not selected",
};

function comparison(value: number | null, noun: string) {
  if (value === null) return `No previous-period ${noun}`;
  if (value === 0) return `No change from previous period`;
  return `${Math.abs(value).toFixed(1)}% ${value > 0 ? "higher" : "lower"} than previous period`;
}

export function DashboardPage() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const merchantId = membership?.merchant.id ?? "";
  const [preset, setPreset] = useState<DashboardPreset>("7d");
  const queryInput = { preset, currency: "USD" as const };
  const dashboard = useQuery({
    queryKey: paymentQueryKeys.dashboard(merchantId, queryInput),
    queryFn: () =>
      authenticatedRequest(queryClient, () => paymentsApi.dashboard(merchantId, queryInput)),
    enabled: Boolean(merchantId),
  });
  const data = dashboard.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        description="Merchant-scoped sandbox payment activity."
        action={
          <div className="flex flex-wrap gap-2">
            <label>
              <span className="sr-only">Dashboard date range</span>
              <select
                aria-label="Dashboard date range"
                value={preset}
                onChange={(event) => setPreset(event.target.value as DashboardPreset)}
                className="min-h-11 rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="7d">Last 7 days</option>
                <option value="30d">Last 30 days</option>
                <option value="90d">Last 90 days</option>
              </select>
            </label>
            <Button variant="outline" disabled title="Reports are not available yet">
              <Download className="mr-2 size-4" aria-hidden="true" />
              Export report
            </Button>
          </div>
        }
      />

      {!membership ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">
            Join a merchant workspace to view payment analytics.
          </CardContent>
        </Card>
      ) : dashboard.isError ? (
        <Card role="alert">
          <CardContent className="flex flex-col items-start gap-3 p-6">
            <p>Payment analytics could not be loaded.</p>
            <Button variant="outline" onClick={() => void dashboard.refetch()}>
              <RefreshCw className="mr-2 size-4" aria-hidden="true" />
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : null}

      <section aria-labelledby="metrics-heading">
        <h2 id="metrics-heading" className="sr-only">
          Business metrics
        </h2>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {dashboard.isPending || !data ? (
            Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="h-32 rounded-xl" />
            ))
          ) : (
            <>
              <MetricCard
                label="Gross revenue"
                amountMinor={data.grossRevenueMinor}
                change={comparison(data.previousPeriod.grossRevenueChangePercent, "revenue")}
                trend={
                  (data.previousPeriod.grossRevenueChangePercent ?? 0) > 0
                    ? "up"
                    : (data.previousPeriod.grossRevenueChangePercent ?? 0) < 0
                      ? "down"
                      : "neutral"
                }
              />
              <MetricCard
                label="Total payments"
                value={data.totalPayments.toLocaleString()}
                change={comparison(data.previousPeriod.totalPaymentsChangePercent, "payments")}
                trend={
                  (data.previousPeriod.totalPaymentsChangePercent ?? 0) > 0
                    ? "up"
                    : (data.previousPeriod.totalPaymentsChangePercent ?? 0) < 0
                      ? "down"
                      : "neutral"
                }
              />
              <MetricCard
                label="Payment success rate"
                value={
                  data.successRate === null ? "Unavailable" : `${data.successRate.toFixed(1)}%`
                }
                change={`${data.successfulPayments} succeeded · ${data.failedPayments} failed`}
                trend="neutral"
              />
              <MetricCard
                label={data.netRevenueComplete ? "Net revenue" : "Net revenue (known fees)"}
                amountMinor={data.netRevenueMinor}
                change={
                  <>
                    <CurrencyDisplay amountMinor={data.totalFeesMinor} currency={data.currency} />{" "}
                    in confirmed processing fees
                    {data.pendingFeePayments > 0
                      ? ` · ${data.pendingFeePayments} fee reconciliation pending`
                      : ""}
                  </>
                }
                trend="neutral"
              />
            </>
          )}
        </div>
      </section>

      {data ? (
        <>
          <section className="grid gap-6 xl:grid-cols-[minmax(0,1.5fr)_minmax(18rem,0.5fr)]">
            <Card>
              <CardHeader>
                <CardTitle>Revenue</CardTitle>
                <CardDescription>
                  Daily successful payment volume · {preset.replace("d", " days")}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <RevenueChart data={data.revenueByDay} currency={data.currency} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Payment methods</CardTitle>
                <CardDescription>Share of successful sandbox payments</CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                {data.paymentMethodDistribution.length ? (
                  data.paymentMethodDistribution.map((item) => {
                    const distributedPayments = data.paymentMethodDistribution.reduce(
                      (total, method) => total + method.paymentCount,
                      0,
                    );
                    const percent =
                      distributedPayments === 0
                        ? 0
                        : (item.paymentCount / distributedPayments) * 100;
                    return (
                      <div key={item.paymentMethod}>
                        <div className="mb-2 flex justify-between text-sm">
                          <span>{methodLabels[item.paymentMethod]}</span>
                          <span className="tabular-nums text-muted-foreground">
                            {percent.toFixed(1)}%
                          </span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${percent}%` }}
                            aria-hidden="true"
                          />
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No successful payments in this period.
                  </p>
                )}
              </CardContent>
            </Card>
          </section>

          <Card>
            <CardHeader>
              <CardTitle>Recent transactions</CardTitle>
              <CardDescription>
                Fictional sandbox records for the selected merchant.
              </CardDescription>
            </CardHeader>
            <CardContent className="px-0 pb-0">
              <Table>
                <caption className="sr-only">Recent sandbox transactions</caption>
                <TableHeader>
                  <TableRow>
                    <TableHead>Customer</TableHead>
                    <TableHead>Method</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.recentPayments.map((payment) => (
                    <TableRow key={payment.id}>
                      <TableCell className="font-medium">
                        {payment.customerName ?? payment.reference}
                      </TableCell>
                      <TableCell>{methodLabels[payment.paymentMethod]}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {new Intl.DateTimeFormat("en-US", {
                          dateStyle: "medium",
                          timeZone: "UTC",
                        }).format(new Date(payment.createdAt))}
                      </TableCell>
                      <TableCell>
                        <PaymentStatusBadge status={payment.status} />
                      </TableCell>
                      <TableCell className="text-right font-medium">
                        <CurrencyDisplay
                          amountMinor={payment.amountMinor}
                          currency={payment.currency}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                  {data.recentPayments.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                        No payments have been recorded for this merchant.
                      </TableCell>
                    </TableRow>
                  ) : null}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}
