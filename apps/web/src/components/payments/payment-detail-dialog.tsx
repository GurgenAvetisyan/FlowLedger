import type { PaymentMethod } from "@flowledger/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { CurrencyDisplay, PaymentStatusBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/display";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/overlays";
import { paymentQueryKeys, paymentsApi } from "@/lib/api-client";
import { authenticatedRequest } from "@/lib/authenticated-request";

export const paymentMethodLabels: Record<PaymentMethod, string> = {
  card: "Card",
  bank_transfer: "Bank transfer",
  crypto: "Crypto",
  unselected: "Not selected",
};

export function formatUtcDate(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value));
}

export function PaymentDetailDialog({
  merchantId,
  paymentId,
  onClose,
}: {
  merchantId: string;
  paymentId: string | undefined;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [copiedHash, setCopiedHash] = useState(false);
  const resolvedId = paymentId ?? "";
  const detail = useQuery({
    queryKey: paymentQueryKeys.detail(merchantId, resolvedId),
    queryFn: () =>
      authenticatedRequest(queryClient, () => paymentsApi.detail(merchantId, resolvedId)),
    enabled: Boolean(merchantId && resolvedId),
  });
  const events = useQuery({
    queryKey: paymentQueryKeys.events(merchantId, resolvedId),
    queryFn: () =>
      authenticatedRequest(queryClient, () => paymentsApi.events(merchantId, resolvedId)),
    enabled: Boolean(merchantId && resolvedId),
  });
  const value = detail.data;

  const copyHash = async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedHash(true);
      window.setTimeout(() => setCopiedHash(false), 1800);
    } catch {
      setCopiedHash(false);
    }
  };

  return (
    <Dialog open={Boolean(paymentId)} onOpenChange={(open) => !open && onClose()}>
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
          <div className="mt-6 min-w-0 space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-all font-mono text-sm">{value.reference}</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {value.customerName ?? "No customer name"}
                </p>
              </div>
              <PaymentStatusBadge status={value.status} />
            </div>
            <dl className="grid min-w-0 gap-4 rounded-lg border p-4 sm:grid-cols-2">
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
                ["Method", paymentMethodLabels[value.paymentMethod]],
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
                ["Created", formatUtcDate(value.createdAt)],
                [
                  "Completed",
                  value.succeededAt ? formatUtcDate(value.succeededAt) : "Not completed",
                ],
                ...(value.crypto
                  ? ([
                      ["Network", value.crypto.networkName],
                      ["Chain ID", value.crypto.chainId],
                      ["Token", `${value.crypto.amountTokenDisplay} ${value.crypto.tokenSymbol}`],
                      [
                        "Confirmations",
                        <span className="whitespace-nowrap tabular-nums">
                          {value.crypto.confirmationsObserved}/{value.crypto.requiredConfirmations}
                          {value.crypto.confirmationsObserved >= value.crypto.requiredConfirmations
                            ? " (threshold met)"
                            : ""}
                        </span>,
                      ],
                      [
                        "Chain status",
                        value.crypto.confirmationState?.replaceAll("_", " ") ?? "No evidence yet",
                      ],
                      [
                        "Investigation required",
                        value.crypto.confirmationState === "investigation_required" ? "Yes" : "No",
                      ],
                      [
                        "Transaction hash",
                        value.crypto.txHash ? (
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="break-all font-mono text-xs">
                              {value.crypto.txHash}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => void copyHash(value.crypto!.txHash!)}
                            >
                              {copiedHash ? (
                                <>
                                  <Check className="mr-1 size-3.5" aria-hidden="true" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="mr-1 size-3.5" aria-hidden="true" />
                                  Copy
                                </>
                              )}
                            </Button>
                          </span>
                        ) : (
                          "Not observed"
                        ),
                      ],
                      [
                        "Evidence observed",
                        value.crypto.observedAt
                          ? formatUtcDate(value.crypto.observedAt)
                          : "Not observed",
                      ],
                      [
                        "Evidence confirmed",
                        value.crypto.confirmedAt
                          ? formatUtcDate(value.crypto.confirmedAt)
                          : "Not confirmed",
                      ],
                      ...(value.crypto.diagnosticCode
                        ? ([["Investigation code", value.crypto.diagnosticCode]] as const)
                        : []),
                    ] as const)
                  : []),
              ].map(([label, content]) => (
                <div key={String(label)} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 min-w-0 [overflow-wrap:anywhere] text-sm font-medium">
                    {content}
                  </dd>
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
                        {formatUtcDate(event.createdAt)}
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
