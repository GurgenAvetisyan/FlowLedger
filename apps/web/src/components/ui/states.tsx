import { AlertCircle, Inbox, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./button";

function StateFrame({
  icon,
  title,
  description,
  action,
  role,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  role?: "alert" | "status";
}) {
  return (
    <div
      className="flex min-h-56 flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center"
      role={role}
    >
      <div className="mb-3 text-muted-foreground">{icon}</div>
      <h2 className="font-semibold">{title}</h2>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function EmptyState({
  title = "Nothing here yet",
  description = "Content will appear here when it becomes available.",
}: {
  title?: string;
  description?: string;
}) {
  return (
    <StateFrame
      icon={<Inbox className="size-6" aria-hidden="true" />}
      title={title}
      description={description}
    />
  );
}

export function ErrorState({ onRetry }: { onRetry?: () => void }) {
  return (
    <StateFrame
      role="alert"
      icon={<AlertCircle className="size-6 text-destructive" aria-hidden="true" />}
      title="Something went wrong"
      description="We could not load this content. Try again in a moment."
      action={onRetry ? <Button onClick={onRetry}>Try again</Button> : undefined}
    />
  );
}

export function LoadingState({ label = "Loading content" }: { label?: string }) {
  return (
    <StateFrame
      role="status"
      icon={
        <LoaderCircle
          className="size-6 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
      }
      title={label}
      description="Please wait a moment."
    />
  );
}
