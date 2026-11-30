import { Construction } from "lucide-react";
import { PageHeader } from "@/components/shared";
import { Card, CardContent } from "@/components/ui/display";

const pageCopy = {
  transactions: {
    title: "Transactions",
    description: "Transaction management is not available yet.",
  },
  "payment-links": {
    title: "Payment links",
    description: "Shareable checkout experiences are not available yet.",
  },
  customers: {
    title: "Customers",
    description: "Customer management is not available yet.",
  },
  crypto: {
    title: "Crypto",
    description: "Digital asset capabilities are not available yet.",
  },
  "ai-insights": {
    title: "AI insights",
    description: "Automated financial analysis is not available yet.",
  },
  settings: {
    title: "Settings",
    description: "Workspace configuration is not available yet.",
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
          <h2 className="mt-4 text-lg font-semibold">Not available in this sandbox</h2>
          <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
            {copy.title} functionality is planned but is not part of the current sandbox.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
