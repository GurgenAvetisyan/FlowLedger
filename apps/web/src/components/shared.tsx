import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import type { PaymentStatus } from "@flowledger/shared";
import type { ReactNode } from "react";
import { Badge, Card, CardContent, CardHeader } from "./ui/display";
import { cn } from "@/lib/utils";

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      {action}
    </header>
  );
}

export function CurrencyDisplay({
  amountMinor,
  currency = "USD",
  className,
}: {
  amountMinor: string | number;
  currency?: string;
  className?: string;
}) {
  const minor = BigInt(amountMinor);
  const major = minor / 100n;
  const fraction = (minor % 100n).toString().padStart(2, "0");
  const parts = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).formatToParts(major);
  const formatted = parts
    .map((part) => (part.type === "fraction" ? fraction : part.value))
    .join("");
  return <span className={cn("tabular-nums", className)}>{formatted}</span>;
}

export function PaymentStatusBadge({ status }: { status: PaymentStatus }) {
  const styles: Record<PaymentStatus, string> = {
    succeeded: "bg-success/10 text-success",
    pending: "bg-warning/10 text-warning-foreground",
    processing: "bg-primary/10 text-primary",
    failed: "bg-destructive/10 text-destructive",
    expired: "bg-muted text-muted-foreground",
  };
  return (
    <Badge className={styles[status]}>{status.charAt(0).toUpperCase() + status.slice(1)}</Badge>
  );
}

export function MetricCard({
  label,
  amountMinor,
  value,
  change,
  trend = "up",
}: {
  label: string;
  amountMinor?: string | number;
  value?: string;
  change: ReactNode;
  trend?: "up" | "down" | "neutral";
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <p className="text-sm font-medium text-muted-foreground">{label}</p>
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-semibold">
          {amountMinor === undefined ? value : <CurrencyDisplay amountMinor={amountMinor} />}
        </div>
        <p
          className={cn(
            "mt-2 flex items-center gap-1 text-xs",
            trend === "up" && "text-success",
            trend === "down" && "text-destructive",
            trend === "neutral" && "text-muted-foreground",
          )}
        >
          {trend === "up" ? <ArrowUpRight className="size-3.5" aria-hidden="true" /> : null}
          {trend === "down" ? <ArrowDownRight className="size-3.5" aria-hidden="true" /> : null}
          {trend === "neutral" ? <Minus className="size-3.5" aria-hidden="true" /> : null}
          {change}
        </p>
      </CardContent>
    </Card>
  );
}
