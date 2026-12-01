import { emailSchema } from "@flowledger/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleDollarSign, RefreshCw, ShieldCheck } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { CurrencyDisplay } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, Skeleton } from "@/components/ui/display";
import { FieldError, Input, Label } from "@/components/ui/form";
import { paymentLinkQueryKeys, paymentLinksApi } from "@/lib/api-client";
import {
  redirectToCryptoCheckout,
  redirectToSimulatorCheckout,
  redirectToStripeCheckout,
} from "@/lib/external-navigation";

function checkoutCopy(mode: "sandbox" | "stripe_test" | "local_simulator" | "local_crypto") {
  if (mode === "stripe_test") {
    return {
      title: "Stripe test-mode checkout",
      body: "Payment details are collected securely by Stripe in test mode. No real money will move.",
      cta: "Continue to secure payment",
    };
  }
  if (mode === "local_simulator") {
    return {
      title: "Local payment simulator",
      body: "This demo uses FlowLedger's self-contained simulator. No card numbers, banking credentials, or external payment APIs are used.",
      cta: "Continue to simulator checkout",
    };
  }
  if (mode === "local_crypto") {
    return {
      title: "Local crypto test checkout",
      body: "This demo uses a local Anvil chain and fictional FlowLedger Test USD (mUSDC). No browser wallet, seed phrase, or real cryptocurrency is required.",
      cta: "Continue to crypto checkout",
    };
  }
  return {
    title: "Sandbox checkout",
    body: "External payment processing is not connected. No card or banking details will be requested, and no money will move.",
    cta: "Create sandbox payment",
  };
}

export default function PublicCheckoutPage() {
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const idempotencyKey = useRef(crypto.randomUUID());
  const [customerEmail, setCustomerEmail] = useState("");
  const [emailError, setEmailError] = useState<string>();
  const link = useQuery({
    queryKey: paymentLinkQueryKeys.public(token),
    queryFn: () => paymentLinksApi.publicLink(token),
    enabled: Boolean(token),
    retry: false,
  });
  const checkout = useMutation({
    mutationFn: () =>
      paymentLinksApi.checkout(
        token,
        { customerEmail: customerEmail.trim() || null },
        idempotencyKey.current,
      ),
    onSuccess: (result) => {
      if (result.mode === "stripe_test" && result.redirectUrl) {
        redirectToStripeCheckout(result.redirectUrl);
        return;
      }
      if (result.mode === "local_simulator" && result.redirectUrl) {
        redirectToSimulatorCheckout(result.redirectUrl);
        return;
      }
      if (result.mode === "local_crypto" && result.redirectUrl) {
        redirectToCryptoCheckout(result.redirectUrl);
        return;
      }
      navigate(`/checkout/${result.checkoutToken}/status`);
    },
  });
  const submit = () => {
    if (customerEmail.trim() && !emailSchema.safeParse(customerEmail).success) {
      setEmailError("Enter a valid email address");
      return;
    }
    setEmailError(undefined);
    checkout.mutate();
  };
  const copy = checkoutCopy(link.data?.checkoutMode ?? "local_simulator");

  return (
    <main className="min-h-screen bg-background px-4 py-10 text-foreground sm:py-16">
      <div className="mx-auto max-w-xl">
        <div className="mb-8 flex items-center justify-center gap-3 text-lg font-semibold">
          <span className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
            <CircleDollarSign className="size-5" aria-hidden="true" />
          </span>
          FlowLedger
        </div>
        {link.isPending ? (
          <Skeleton className="h-96 rounded-xl" />
        ) : link.isError ? (
          <Card role="alert">
            <CardContent className="grid min-h-64 place-items-center p-8 text-center">
              <div>
                <h1 className="text-xl font-semibold">Payment link unavailable</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  This payment link could not be found or loaded.
                </p>
                <Button className="mt-5" variant="outline" onClick={() => void link.refetch()}>
                  <RefreshCw className="mr-2 size-4" /> Retry
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : link.data.status !== "active" ? (
          <Card>
            <CardContent className="grid min-h-64 place-items-center p-8 text-center">
              <div>
                <h1 className="text-xl font-semibold">
                  {link.data.status === "expired"
                    ? "Payment link expired"
                    : "Payment link unavailable"}
                </h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  This link cannot start a new checkout.
                </p>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader className="text-center">
              <p className="text-sm text-muted-foreground">{link.data.merchantName}</p>
              <CardTitle className="text-2xl">{link.data.title}</CardTitle>
              {link.data.description ? (
                <p className="text-sm text-muted-foreground">{link.data.description}</p>
              ) : null}
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="rounded-xl bg-muted p-6 text-center">
                <p className="text-xs uppercase tracking-wide text-muted-foreground">Amount</p>
                <CurrencyDisplay
                  className="mt-2 block text-3xl font-semibold"
                  amountMinor={link.data.amountMinor}
                  currency={link.data.currency}
                />
              </div>
              <div>
                <Label htmlFor="checkout-email">Email address (optional)</Label>
                <Input
                  id="checkout-email"
                  type="email"
                  autoComplete="email"
                  value={customerEmail}
                  onChange={(event) => setCustomerEmail(event.target.value)}
                  aria-invalid={Boolean(emailError)}
                />
                {emailError ? <FieldError>{emailError}</FieldError> : null}
              </div>
              <div className="rounded-lg border border-warning/30 bg-warning/10 p-4 text-sm">
                <p className="font-medium">{copy.title}</p>
                <p className="mt-1 text-muted-foreground">{copy.body}</p>
              </div>
              {checkout.isError ? (
                <FieldError>
                  Checkout could not be created. Retry uses the same protected request key.
                </FieldError>
              ) : null}
              <Button className="w-full" size="lg" disabled={checkout.isPending} onClick={submit}>
                {checkout.isPending ? "Preparing secure checkout…" : copy.cta}
              </Button>
              <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <ShieldCheck className="size-4" aria-hidden="true" />
                FlowLedger does not collect payment credentials.
              </p>
            </CardContent>
          </Card>
        )}
      </div>
    </main>
  );
}
