import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleDollarSign, Copy, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { CurrencyDisplay } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, Skeleton } from "@/components/ui/display";
import { cryptoCheckoutApi, cryptoCheckoutQueryKeys } from "@/lib/api-client";

export default function CryptoCheckoutPage() {
  const { sessionId = "" } = useParams();
  const idempotencyKey = useRef(crypto.randomUUID());
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const details = useQuery({
    queryKey: cryptoCheckoutQueryKeys.session(sessionId),
    queryFn: () => cryptoCheckoutApi.session(sessionId),
    enabled: Boolean(sessionId),
    refetchInterval: (query) =>
      query.state.data?.paymentStatus === "succeeded" ||
      query.state.data?.confirmationState === "confirmed"
        ? false
        : 2_000,
  });
  const send = useMutation({
    mutationFn: () =>
      cryptoCheckoutApi.sendTestTokens(sessionId, {
        checkoutToken: details.data!.checkoutToken,
        idempotencyKey: idempotencyKey.current,
      }),
    onSuccess: async () => {
      await details.refetch();
    },
  });
  const refresh = useMutation({
    mutationFn: () => cryptoCheckoutApi.refresh(sessionId),
    onSuccess: async () => {
      await details.refetch();
    },
  });

  const copyAddress = async () => {
    if (!details.data?.receivingAddress) return;
    try {
      await navigator.clipboard.writeText(details.data.receivingAddress);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <main className="min-h-screen bg-background px-4 py-10 text-foreground sm:py-16">
      <div className="mx-auto max-w-xl">
        <div className="mb-8 flex items-center justify-center gap-3 text-lg font-semibold">
          <span className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
            <CircleDollarSign className="size-5" aria-hidden="true" />
          </span>
          FlowLedger
        </div>
        {details.isPending ? (
          <Skeleton className="h-96 rounded-xl" />
        ) : details.isError || !details.data ? (
          <Card role="alert">
            <CardContent className="grid min-h-64 place-items-center p-8 text-center">
              <div>
                <h1 className="text-xl font-semibold">Crypto checkout unavailable</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  This local crypto checkout could not be loaded.
                </p>
                <Button className="mt-5" variant="outline" onClick={() => void details.refetch()}>
                  <RefreshCw className="mr-2 size-4" /> Retry
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>{details.data.title}</CardTitle>
              <p className="text-sm text-muted-foreground">{details.data.merchantName}</p>
            </CardHeader>
            <CardContent className="space-y-5">
              <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                {details.data.disclosure}
              </p>
              <div className="grid gap-1 text-sm">
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">USD amount</span>
                  <CurrencyDisplay amountMinor={details.data.amountUsdMinor} currency="USD" />
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">Expected {details.data.tokenSymbol}</span>
                  <span className="font-mono">{details.data.amountTokenDisplay}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">Network</span>
                  <span>
                    {details.data.networkName} (chain {details.data.chainId})
                  </span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">Token contract</span>
                  <span className="truncate font-mono text-xs">{details.data.tokenAddress}</span>
                </div>
              </div>
              <div>
                <p className="mb-2 text-sm font-medium">Receiving address</p>
                <div className="flex items-center gap-2">
                  <code className="block flex-1 truncate rounded-md border bg-muted/40 px-3 py-2 text-xs">
                    {details.data.receivingAddress}
                  </code>
                  <Button type="button" variant="outline" onClick={() => void copyAddress()}>
                    <Copy className="size-4" />
                    <span className="sr-only">Copy receiving address</span>
                  </Button>
                </div>
                {copyState === "copied" ? (
                  <p className="mt-1 text-xs text-muted-foreground">Address copied</p>
                ) : null}
              </div>
              <div className="grid gap-1 text-sm">
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">Payment status</span>
                  <span>{details.data.paymentStatus}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">Confirmations</span>
                  <span>
                    {details.data.confirmationsObserved}/{details.data.requiredConfirmations}
                  </span>
                </div>
                {details.data.txHash ? (
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Transaction</span>
                    <span className="truncate font-mono text-xs">{details.data.txHash}</span>
                  </div>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-3">
                {details.data.demoFundingEnabled && details.data.paymentStatus === "pending" ? (
                  <Button type="button" disabled={send.isPending} onClick={() => send.mutate()}>
                    {send.isPending ? "Sending…" : "Send test tokens"}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  disabled={refresh.isPending}
                  onClick={() => refresh.mutate()}
                >
                  <RefreshCw className="mr-2 size-4" /> Refresh
                </Button>
                {details.data.paymentStatus === "succeeded" ? (
                  <Button variant="secondary" asChild>
                    <Link to={`/checkout/${details.data.checkoutToken}/status`}>View status</Link>
                  </Button>
                ) : null}
              </div>
              {send.isError ? (
                <p className="text-sm text-destructive" role="alert">
                  {(send.error as Error).message}
                </p>
              ) : null}
            </CardContent>
          </Card>
        )}
      </div>
    </main>
  );
}
