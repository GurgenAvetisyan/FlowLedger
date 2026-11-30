import { Construction } from "lucide-react";
import { PageHeader } from "@/components/shared";
import { Card, CardContent } from "@/components/ui/display";

const pageCopy = {
  transactions: {
    title: "Transactions",
    description: "Review and reconcile merchant activity.",
  },
  "payment-links": {
    title: "Payment links",
    description: "Create shareable checkout experiences.",
  },
  customers: {
    title: "Customers",
    description: "Understand your customer relationships.",
  },
  crypto: {
    title: "Crypto",
    description: "Digital asset capabilities are outside the current phase.",
  },
  "ai-insights": {
    title: "AI insights",
    description: "Intelligent analysis is outside the current phase.",
  },
  settings: {
    title: "Settings",
    description: "Configure your demonstration workspace.",
  },
} as const;

export type PlaceholderPageName = keyof typeof pageCopy;

export function PlaceholderPage({ page }: { page: PlaceholderPageName }) {
  const copy = pageCopy[page];
  return (
    <div className="space-y-6">
      <PageHeader title={copy.title} description={copy.description} />
      <Card>
        <CardContent className="flex min-h-[24rem] flex-col items-center justify-center p-8 text-center">
          <span className="grid size-12 place-items-center rounded-xl bg-primary/10 text-primary">
            <Construction className="size-6" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-lg font-semibold">Foundation ready</h2>
          <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
            This page establishes navigation and presentation structure. No{" "}
            {copy.title.toLowerCase()} functionality is implemented yet.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
