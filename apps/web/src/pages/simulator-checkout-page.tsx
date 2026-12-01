import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleDollarSign, FlaskConical, RefreshCw, ShieldCheck } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { CurrencyDisplay, PaymentStatusBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, Skeleton } from "@/components/ui/display";
import { FieldError } from "@/components/ui/form";
import { paymentLinkQueryKeys, paymentLinksApi, simulatorApi } from "@/lib/api-client";

const scenarioCopy: Record<string, { title: string; description: string }> = {
  succeed: {
    title: "Successful payment",
    description: "Mark the session paid and emit a signed completed event with a simulated fee.",
  },
  fail: {
    title: "Failed payment",
    description: "Complete the session as unpaid and emit an async payment failed event.",
  },
  pending: {
    title: "Pending / processing",
    description: "Complete the session without settlement so the payment remains processing.",
  },
  expire: {
    title: "Expire session",
    description: "Expire the open checkout and emit a signed expiration event.",
  },
  duplicate_last_event: {
    title: "Duplicate webhook",
    description: "Re-deliver the last signed simulator event to exercise deduplication.",
  },
  out_of_order_expire_then_pay: {
    title: "Out-of-order events",
    description: "Deliver expire then paid events to exercise reconciliation ordering.",
  },
  provider_failure: {
    title: "Next create fails",
    description: "Arm a controlled ambiguous failure for the next checkout creation attempt.",
  },
};

export default function SimulatorCheckoutPage() {
  const { sessionId = "" } = useParams();
  const queryClient = useQueryClient();
  const session = useQuery({
    queryKey: ["simulator-session", sessionId],
    queryFn: () => simulatorApi.session(sessionId),
    enabled: Boolean(sessionId),
    retry: false,
  });
  const paymentStatus = useQuery({
    queryKey: paymentLinkQueryKeys.checkout(session.data?.checkoutToken ?? ""),
    queryFn: ({ signal }) => paymentLinksApi.status(session.data!.checkoutToken, signal),
    enabled: Boolean(session.data?.checkoutToken),
    retry: false,
  });
  const scenario = useMutation({
    mutationFn: (name: string) => simulatorApi.applyScenario(sessionId, name),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["simulator-session", sessionId] }),
        queryClient.invalidateQueries({
          queryKey: paymentLinkQueryKeys.checkout(session.data?.checkoutToken ?? ""),
        }),
      ]);
    },
  });

  return (
    <main className="min-h-screen bg-background px-4 py-10 text-foreground sm:py-16">
      <div className="mx-auto max-w-2xl">
        <div className="mb-8 flex items-center justify-center gap-3 text-lg font-semibold">
          <span className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
            <CircleDollarSign className="size-5" aria-hidden="true" />
          </span>
          FlowLedger
        </div>
        {session.isPending ? (
          <Skeleton className="h-[32rem] rounded-xl" />
        ) : session.isError ? (
          <Card role="alert">
            <CardContent className="grid min-h-64 place-items-center p-8 text-center">
              <div>
                <h1 className="text-xl font-semibold">Simulator checkout unavailable</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  This local simulator session was not found, or simulator endpoints are disabled.
                </p>
                <Button className="mt-5" variant="outline" onClick={() => void session.refetch()}>
                  <RefreshCw className="mr-2 size-4" /> Retry
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader className="text-center">
              <FlaskConical className="mx-auto size-9 text-primary" aria-hidden="true" />
              <CardTitle className="text-2xl">Local payment simulator</CardTitle>
              <p className="text-sm text-muted-foreground">
                Explicitly fictional checkout. No card numbers, CVC values, or bank credentials are
                collected.
              </p>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="rounded-xl bg-muted p-6 text-center">
                <p className="text-xs uppercase tracking-wide text-muted-foreground">Amount</p>
                <CurrencyDisplay
                  className="mt-2 block text-3xl font-semibold"
                  amountMinor={session.data.amountMinor}
                  currency={session.data.currency}
                />
                <p className="mt-3 text-sm text-muted-foreground">
                  Session {session.data.checkoutState} · payment {session.data.paymentState}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Simulated fee{" "}
                  {session.data.feeStatus === "known" ? (
                    <CurrencyDisplay
                      amountMinor={session.data.feeMinor}
                      currency={session.data.currency}
                    />
                  ) : (
                    "pending"
                  )}
                </p>
              </div>
              <div className="rounded-lg border border-border p-4 text-center">
                <p className="text-xs uppercase tracking-wide text-muted-foreground">
                  Persisted payment status
                </p>
                <div className="mt-3 flex justify-center">
                  {paymentStatus.data ? (
                    <PaymentStatusBadge status={paymentStatus.data.status} />
                  ) : (
                    <span className="text-sm text-muted-foreground">Loading backend status…</span>
                  )}
                </div>
              </div>
              <div className="rounded-lg border border-warning/30 bg-warning/10 p-4 text-sm">
                <p className="font-medium">Simulated activity only</p>
                <p className="mt-1 text-muted-foreground">
                  Successful scenarios create merchant-visible payments labeled{" "}
                  <code>local_simulator</code>. They are not Stripe test-mode charges and are not
                  real financial transfers.
                </p>
              </div>
              <div className="grid gap-3">
                {session.data.scenarios.map((name) => {
                  const copy = scenarioCopy[name] ?? {
                    title: name,
                    description: "Apply this server-trusted simulator scenario.",
                  };
                  return (
                    <Button
                      key={name}
                      variant="outline"
                      className="h-auto flex-col items-start gap-1 whitespace-normal px-4 py-3 text-left"
                      disabled={scenario.isPending}
                      onClick={() => scenario.mutate(name)}
                    >
                      <span className="font-medium">{copy.title}</span>
                      <span className="text-xs font-normal text-muted-foreground">
                        {copy.description}
                      </span>
                    </Button>
                  );
                })}
              </div>
              {scenario.isError ? (
                <FieldError>The selected simulator scenario could not be applied.</FieldError>
              ) : null}
              {scenario.isSuccess ? (
                <p className="text-sm text-muted-foreground" role="status">
                  Applied {scenario.data.applied}. Checkout is {scenario.data.checkoutState} with
                  payment {scenario.data.paymentState}.
                </p>
              ) : null}
              <div className="flex flex-wrap gap-3">
                <Button
                  variant="outline"
                  onClick={() => {
                    void session.refetch();
                    void paymentStatus.refetch();
                  }}
                >
                  <RefreshCw className="mr-2 size-4" /> Refresh status
                </Button>
                <Button asChild variant="outline">
                  <Link to={`/checkout/${session.data.checkoutToken}/status`}>
                    Open checkout status
                  </Link>
                </Button>
              </div>
              <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <ShieldCheck className="size-4" aria-hidden="true" />
                Status changes come from signed simulator events processed by the same payment
                pipeline as Stripe webhooks.
              </p>
            </CardContent>
          </Card>
        )}
      </div>
    </main>
  );
}
