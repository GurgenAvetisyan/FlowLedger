import type { PaymentStatus } from "@/components/shared";

export const revenueByDay = [
  { day: "Mon", amountMinor: 184000 },
  { day: "Tue", amountMinor: 246000 },
  { day: "Wed", amountMinor: 219000 },
  { day: "Thu", amountMinor: 301000 },
  { day: "Fri", amountMinor: 284000 },
  { day: "Sat", amountMinor: 332000 },
  { day: "Sun", amountMinor: 378000 },
] as const;

export const dashboardMetrics = [
  { label: "Total revenue", amountMinor: 1_944_380, change: "12.5% from last week", trend: "up" },
  { label: "Total payments", value: "1,304", change: "47 more than last week", trend: "up" },
  { label: "Payment success rate", value: "98.4%", change: "0.6 points higher", trend: "up" },
  { label: "Net revenue", amountMinor: 1_822_070, change: "After sandbox fees", trend: "neutral" },
] as const;

export interface DemoTransaction {
  id: string;
  customer: string;
  method: "Visa" | "Mastercard" | "Bank";
  amountMinor: number;
  status: PaymentStatus;
  date: string;
}

export const recentTransactions: readonly DemoTransaction[] = [
  {
    id: "txn_demo_1042",
    customer: "Northstar Studio",
    method: "Visa",
    amountMinor: 24900,
    status: "succeeded",
    date: "Nov 30, 2026",
  },
  {
    id: "txn_demo_1041",
    customer: "Harbor & Pine",
    method: "Bank",
    amountMinor: 125000,
    status: "pending",
    date: "Nov 30, 2026",
  },
  {
    id: "txn_demo_1040",
    customer: "Acme Workshop",
    method: "Mastercard",
    amountMinor: 8900,
    status: "failed",
    date: "Nov 29, 2026",
  },
  {
    id: "txn_demo_1039",
    customer: "Summit Goods",
    method: "Visa",
    amountMinor: 34950,
    status: "refunded",
    date: "Nov 29, 2026",
  },
] as const;
