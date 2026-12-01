import { useQuery } from "@tanstack/react-query";
import { CircleDollarSign, Clock3, RefreshCw } from "lucide-react";
import { useRef } from "react";
import { useParams } from "react-router-dom";
import { CurrencyDisplay, PaymentStatusBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, Skeleton } from "@/components/ui/display";
import { paymentLinkQueryKeys, paymentLinksApi } from "@/lib/api-client";

const descriptions = {
  pending: "This payment is awaiting authoritative provider confirmation.",
  processing: "The payment provider reports that this payment is processing.",
  succeeded: "The payment provider has confirmed this payment.",
  failed: "The payment provider reported that this payment failed.",
  expired: "This checkout expired before a payment was confirmed.",
} as const;

export default function CheckoutStatusPage() {
  const { token = "" } = useParams();
  const pollingStartedAt = useRef(Date.now());
  const status = useQuery({
    queryKey: paymentLinkQueryKeys.checkout(token),
    queryFn: ({ signal }) => paymentLinksApi.status(token, signal),
    enabled: Boolean(token),
    retry: false,
    refetchInterval: (query) => {
      const value = query.state.data;
      if (!value || !["pending", "processing"].includes(value.status)) return false;
      if (value.providerStatus === "failed" || value.providerStatus === "reconciliation_required") {
        return false;
      }
      return Date.now() - pollingStartedAt.current < 2 * 60 * 1_000 ? 5_000 : false;
    },
  });
  return (
    <main className="min-h-screen bg-background px-4 py-10 text-foreground sm:py-16">
      <div className="mx-auto max-w-xl">
        <div className="mb-8 flex items-center justify-center gap-3 text-lg font-semibold">
          <span className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
            <CircleDollarSign className="size-5" aria-hidden="true" />
          </span>
          FlowLedger
        </div>
        {status.isPending ? (
          <Skeleton className="h-80 rounded-xl" />
        ) : status.isError ? (
          <Card role="alert">
            <CardContent className="grid min-h-64 place-items-center p-8 text-center">
              <div>
                <h1 className="text-xl font-semibold">Checkout status unavailable</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  The checkout token is invalid or the status service is unavailable.
                </p>
                <Button className="mt-5" variant="outline" onClick={() => void status.refetch()}>
                  <RefreshCw className="mr-2 size-4" /> Retry
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader className="items-center text-center">
              <Clock3 className="size-9 text-primary" aria-hidden="true" />
              <p className="text-sm text-muted-foreground">{status.data.merchantName}</p>
              <CardTitle className="text-2xl">{status.data.paymentTitle}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-6 text-center">
              <div>
                <PaymentStatusBadge status={status.data.status} />
                <p className="mt-3 text-sm text-muted-foreground">
                  {status.data.providerStatus === "reconciliation_required"
                    ? "Provider confirmation requires operator reconciliation. No duplicate payment session will be created automatically."
                    : status.data.providerStatus === "indeterminate"
                      ? "The provider setup outcome is uncertain. Status remains pending while it is reconciled."
                      : descriptions[status.data.status]}
                </p>
              </div>
              <CurrencyDisplay
                className="block text-3xl font-semibold"
                amountMinor={status.data.amountMinor}
                currency={status.data.currency}
              />
              <Button
                variant="outline"
                onClick={() => void status.refetch()}
                disabled={status.isFetching}
              >
                <RefreshCw className="mr-2 size-4" />
                {status.isFetching ? "Refreshing…" : "Refresh status"}
              </Button>
              <p className="text-xs text-muted-foreground">
                Status is read from the server. Browser redirects and query parameters cannot mark a
                payment successful.
              </p>
            </CardContent>
          </Card>
        )}
      </div>
    </main>
  );
}
