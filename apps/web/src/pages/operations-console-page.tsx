import type {
  InvestigationDetail,
  InvestigationStatus,
  InvestigationSummary,
  OperationsProviderMode,
  SystemHealthAssessment,
} from "@flowledger/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  History,
  LoaderCircle,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  StopCircle,
  Terminal,
  XCircle,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useWorkspace } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/display";
import { EmptyState } from "@/components/ui/states";
import { ApiError, operationsApi, operationsQueryKeys } from "@/lib/api-client";
import { cn } from "@/lib/utils";

const SUGGESTED_PROMPTS = [
  "Investigate why payment reconciliation is delayed and identify relevant runbooks.",
  "Check overall service health, PostgreSQL, Redis, and background worker heartbeat freshness.",
  "Inspect failed background jobs and recent sanitized operational errors over the last 24h.",
  "Check payment and AI provider configuration and availability status.",
] as const;

const ACTIVE_STATUSES = new Set<InvestigationStatus>(["queued", "running"]);

function statusBadgeClass(status: InvestigationStatus): string {
  switch (status) {
    case "completed":
      return "border-success/30 bg-success/10 text-success";
    case "completed_with_fallback":
    case "inconclusive":
      return "border-warning/40 bg-warning/10 text-warning-foreground";
    case "queued":
    case "running":
      return "border-primary/30 bg-primary/10 text-primary";
    case "cancelled":
      return "border-muted bg-muted text-muted-foreground";
    case "timed_out":
    case "failed":
      return "border-destructive/30 bg-destructive/10 text-destructive";
  }
}

function healthBadgeClass(health: SystemHealthAssessment): string {
  switch (health) {
    case "healthy":
      return "border-success/30 bg-success/10 text-success";
    case "degraded":
      return "border-warning/40 bg-warning/10 text-warning-foreground";
    case "critical":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "unknown":
      return "border-muted bg-muted text-muted-foreground";
  }
}

function formatProviderName(mode: OperationsProviderMode, model: string | null): string {
  if (mode === "rules") return "Deterministic rules";
  if (mode === "ollama") return `ollama${model ? ` · ${model}` : ""}`;
  return `openai_compatible${model ? ` · ${model}` : ""}`;
}

function sourceLabel(detail: InvestigationDetail): string {
  if (ACTIVE_STATUSES.has(detail.status)) {
    const phase = detail.status === "queued" ? "Queued" : "Executing";
    if (detail.configuredProvider === "rules") {
      return `${phase}: Deterministic rules`;
    }
    return `${phase}: LLM (${formatProviderName(detail.configuredProvider, detail.model)})`;
  }
  if (detail.terminationReason === "prohibited_request_rejected") {
    return "Policy gate refusal (read-only boundary)";
  }
  if (detail.fallbackUsed) {
    return `Deterministic fallback (from ${detail.configuredProvider})`;
  }
  if (detail.isLlmGenerated) {
    return `LLM tool-calling (${detail.authoritativeProvider ?? detail.configuredProvider}${detail.model ? ` · ${detail.model}` : ""})`;
  }
  if (
    detail.configuredProvider !== "rules" &&
    (detail.status === "cancelled" || detail.status === "failed" || detail.status === "timed_out")
  ) {
    return `Configured LLM (${formatProviderName(detail.configuredProvider, detail.model)})`;
  }
  return "Deterministic rules (no LLM)";
}

function historySourceBadge(item: InvestigationSummary): string {
  if (ACTIVE_STATUSES.has(item.status)) {
    return item.configuredProvider === "rules" ? "Rules (active)" : "LLM (active)";
  }
  if (item.terminationReason === "prohibited_request_rejected") {
    return "Policy Refusal";
  }
  if (item.isLlmGenerated) return "LLM";
  if (item.fallbackUsed) return "Fallback";
  if (
    item.configuredProvider !== "rules" &&
    (item.status === "cancelled" || item.status === "failed" || item.status === "timed_out")
  ) {
    return `${item.configuredProvider} (${item.status})`;
  }
  if (item.configuredProvider !== "rules" && !item.authoritativeProvider) {
    return item.configuredProvider;
  }
  return "Rules";
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "Unavailable";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Unavailable";
  return parsed.toLocaleString();
}

export function OperationsConsolePage() {
  const { session } = useWorkspace();
  const queryClient = useQueryClient();
  const isOperator = Boolean(session.platformOperator);

  const [question, setQuestion] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Clear operator state if user identity or authorization changes
  useEffect(() => {
    setSelectedId(null);
    setSubmitError(null);
    if (!isOperator) {
      queryClient.removeQueries({ queryKey: operationsQueryKeys.all });
    }
  }, [session.user.id, isOperator, queryClient]);

  const statusQuery = useQuery({
    queryKey: operationsQueryKeys.status(),
    queryFn: ({ signal }) => operationsApi.status(signal),
    enabled: isOperator,
    retry: false,
  });

  const historyQuery = useQuery({
    queryKey: operationsQueryKeys.list({ limit: 15, offset: 0 }),
    queryFn: ({ signal }) => operationsApi.list({ limit: 15, offset: 0 }, signal),
    enabled: isOperator,
    retry: false,
    refetchInterval: (query) => {
      const items = query.state.data?.items;
      if (items?.some((item) => ACTIVE_STATUSES.has(item.status))) {
        return 2_000;
      }
      return false;
    },
  });

  const activeInvestigationId = selectedId ?? historyQuery.data?.items[0]?.id ?? null;

  const detailQuery = useQuery({
    queryKey: activeInvestigationId
      ? operationsQueryKeys.detail(activeInvestigationId)
      : ["operations", "detail", "none"],
    queryFn: ({ signal }) => {
      if (!activeInvestigationId) throw new Error("No investigation selected");
      return operationsApi.detail(activeInvestigationId, signal);
    },
    enabled: isOperator && Boolean(activeInvestigationId),
    retry: false,
    refetchInterval: (query) => {
      const st = query.state.data?.status;
      if (st && ACTIVE_STATUSES.has(st)) {
        return 1_500;
      }
      return false;
    },
  });

  const createMutation = useMutation({
    mutationFn: (prompt: string) => operationsApi.create({ question: prompt }),
    onSuccess: (created) => {
      setSubmitError(null);
      setQuestion("");
      setSelectedId(created.id);
      queryClient.setQueryData(operationsQueryKeys.detail(created.id), created);
      void queryClient.invalidateQueries({ queryKey: operationsQueryKeys.all });
    },
    onError: (error) => {
      if (error instanceof ApiError) {
        setSubmitError(error.message);
      } else {
        setSubmitError("Unable to start operational investigation.");
      }
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => operationsApi.cancel(id),
    onSuccess: (updated) => {
      queryClient.setQueryData(operationsQueryKeys.detail(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: operationsQueryKeys.all });
    },
  });

  if (!isOperator) {
    return (
      <div className="mx-auto max-w-2xl py-8">
        <Card className="border-destructive/30">
          <CardHeader>
            <div className="flex items-center gap-3">
              <ShieldAlert className="size-6 text-destructive" aria-hidden="true" />
              <div>
                <CardTitle>Platform Operator Access Required</CardTitle>
                <CardDescription>
                  System-wide operational investigations require explicit platform operator
                  authorization. Standard merchant roles cannot access infrastructure diagnostics or
                  cross-tenant operational aggregates.
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            <p>
              To provision a local operator account for development, run the local operator CLI
              documented in{" "}
              <code className="rounded bg-muted px-1 py-0.5">docs/operations-agent.md</code>.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const unauthorizedApiError =
    (statusQuery.error instanceof ApiError && statusQuery.error.status === 403) ||
    (historyQuery.error instanceof ApiError && historyQuery.error.status === 403);

  if (unauthorizedApiError) {
    return (
      <div className="mx-auto max-w-2xl py-8" role="alert">
        <Card className="border-destructive/30">
          <CardHeader>
            <CardTitle>Operator Authorization Revoked or Unavailable</CardTitle>
            <CardDescription>
              The API denied access to operations diagnostics (HTTP 403). Your platform operator
              grant may have been revoked.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = question.trim();
    if (trimmed.length < 3 || createMutation.isPending) return;
    setSubmitError(null);
    createMutation.mutate(trimmed);
  };

  const detail = detailQuery.data;
  const isDetailActive = detail ? ACTIVE_STATUSES.has(detail.status) : false;

  const retrievedRunbooks = detail?.report?.retrievedRunbooks ?? [];
  const retrievedRunbookSet = new Set(retrievedRunbooks);
  const referencedOnlyRunbooks = (detail?.report?.relevantRunbooks ?? []).filter(
    (rb) => !retrievedRunbookSet.has(rb),
  );

  const executionProviderLabel = detail
    ? detail.status === "queued"
      ? `Queued (${formatProviderName(detail.configuredProvider, detail.model)})`
      : detail.terminationReason === "prohibited_request_rejected"
        ? "Policy gate (0 tool/LLM calls)"
        : formatProviderName(
            detail.executionProvider ?? detail.configuredProvider,
            (detail.executionProvider ?? detail.configuredProvider) === "rules"
              ? null
              : detail.model,
          )
    : "None";

  const authoritativeProviderLabel = detail
    ? isDetailActive
      ? "Pending finalization"
      : !detail.report
        ? "None — no report generated"
        : detail.authoritativeProvider === "rules"
          ? detail.fallbackUsed
            ? "Deterministic rules (fallback synthesis)"
            : "Deterministic rules"
          : detail.authoritativeProvider
            ? formatProviderName(detail.authoritativeProvider, detail.model)
            : "None — no report generated"
    : "None";

  const fallbackProviderLabel = detail
    ? detail.fallbackUsed
      ? `Deterministic rules (${detail.fallbackReason ?? "fallback"})`
      : "Not invoked"
    : "None";

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Operations Console</h1>
            <Badge variant="outline" className="border-primary/30 bg-primary/10 text-primary">
              Platform Operator · Read-Only Agent
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Run bounded, evidence-grounded operational investigations across service health, queues,
            payment aggregates, provider status, and human-operated runbooks.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void queryClient.invalidateQueries({ queryKey: operationsQueryKeys.all })}
        >
          <RefreshCw className="mr-2 size-4" aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {/* Operational Status Summary */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Cpu className="size-4" aria-hidden="true" />
              Configured Provider
            </CardDescription>
            <CardTitle className="text-base">
              {statusQuery.data
                ? statusQuery.data.configuredProvider === "rules"
                  ? "Deterministic (rules)"
                  : statusQuery.data.configuredProvider === "ollama"
                    ? `Local Ollama (${statusQuery.data.model ?? "unconfigured"})`
                    : `OpenAI-compatible (${statusQuery.data.model ?? "unconfigured"})`
                : statusQuery.isPending
                  ? "Loading..."
                  : "Unavailable"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {statusQuery.data
              ? `Available provider status: ${statusQuery.data.providerAvailability} · Fallback: rules`
              : "Status probe unavailable"}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Activity className="size-4" aria-hidden="true" />
              Operations Queue
            </CardDescription>
            <CardTitle className="text-base">
              {statusQuery.data?.queue.availability === "available"
                ? `${statusQuery.data.queue.waiting ?? 0} waiting · ${statusQuery.data.queue.active ?? 0} active`
                : statusQuery.isPending
                  ? "Loading..."
                  : "Queue unavailable"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {statusQuery.data?.queue.availability === "available"
              ? `${statusQuery.data.queue.failed ?? 0} failed · ${statusQuery.data.queue.delayed ?? 0} delayed`
              : "Redis queue status not observable"}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Clock className="size-4" aria-hidden="true" />
              Execution Budget
            </CardDescription>
            <CardTitle className="text-base">
              {statusQuery.data
                ? `${statusQuery.data.budgetDefaults.maxIterations} iter · ${statusQuery.data.budgetDefaults.maxToolCalls} tools`
                : "6 iter · 8 tools"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {statusQuery.data
              ? `Batch concurrency ${statusQuery.data.budgetDefaults.maxParallelTools} · Timeout ${Math.round(statusQuery.data.budgetDefaults.timeoutMs / 1000)}s`
              : "Bounded execution limits active"}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Database className="size-4" aria-hidden="true" />
              Allowlisted Tools
            </CardDescription>
            <CardTitle className="text-base">
              {statusQuery.data
                ? `${statusQuery.data.registeredTools.length} read-only tools`
                : "8 read-only tools"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            No shell, SQL, filesystem, or payment mutation tools
          </CardContent>
        </Card>
      </div>

      {/* Investigation Input */}
      <Card>
        <CardHeader>
          <CardTitle>Start Operational Investigation</CardTitle>
          <CardDescription>
            Ask an operational question. The agent dynamically selects from registered read-only
            diagnostic tools, collects timestamped evidence, and generates a grounded incident
            report.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="ops-question" className="text-sm font-medium">
                Investigation prompt
              </label>
              <textarea
                id="ops-question"
                rows={3}
                maxLength={1000}
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder="e.g., Investigate why payment reconciliation is delayed and check worker health."
                className="w-full rounded-lg border bg-background px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Read-only diagnostics only. Recommendations require human execution.</span>
                <span>{question.length}/1000</span>
              </div>
            </div>

            {submitError ? (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                <span>{submitError}</span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                disabled={createMutation.isPending || question.trim().length < 3}
              >
                {createMutation.isPending ? (
                  <>
                    <LoaderCircle className="mr-2 size-4 animate-spin" aria-hidden="true" />
                    Queueing...
                  </>
                ) : (
                  <>
                    <Play className="mr-2 size-4" aria-hidden="true" />
                    Run Investigation
                  </>
                )}
              </Button>
            </div>
          </form>

          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">Suggested prompts</p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTED_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => setQuestion(prompt)}
                  className="rounded-lg border bg-muted/40 px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Main Split: Active / Selected Investigation + History */}
      <div className="grid gap-6 lg:grid-cols-12">
        <div className="min-w-0 space-y-6 lg:col-span-8">
          {detail ? (
            <>
              {/* Active Investigation Header & Controls */}
              <Card>
                <CardHeader>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className={statusBadgeClass(detail.status)}>
                          {isDetailActive ? (
                            <LoaderCircle
                              className="mr-1.5 size-3 animate-spin"
                              aria-hidden="true"
                            />
                          ) : null}
                          {detail.status}
                        </Badge>
                        {detail.report ? (
                          <Badge
                            variant="outline"
                            className={healthBadgeClass(detail.report.systemHealthAssessment)}
                          >
                            Health: {detail.report.systemHealthAssessment}
                          </Badge>
                        ) : null}
                        <Badge variant="secondary">{sourceLabel(detail)}</Badge>
                      </div>
                      <CardTitle className="text-lg">
                        {detail.report?.title ?? "Operational Investigation"}
                      </CardTitle>
                      <CardDescription className="break-words">{detail.question}</CardDescription>
                    </div>

                    {isDetailActive ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={cancelMutation.isPending}
                        onClick={() => cancelMutation.mutate(detail.id)}
                      >
                        <StopCircle className="mr-1.5 size-4" aria-hidden="true" />
                        {cancelMutation.isPending ? "Cancelling..." : "Cancel"}
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-4 text-xs text-muted-foreground">
                  <div className="grid gap-3 sm:grid-cols-4">
                    <div>
                      <p className="font-medium text-foreground">Started</p>
                      <p>{formatDateTime(detail.startedAt ?? detail.createdAt)}</p>
                    </div>
                    <div>
                      <p className="font-medium text-foreground">Completed</p>
                      <p>{formatDateTime(detail.completedAt)}</p>
                    </div>
                    <div>
                      <p className="font-medium text-foreground">Tool Calls</p>
                      <p>
                        {detail.usage
                          ? `${detail.usage.toolCallsExecuted} ok / ${detail.usage.toolCallsRejected} rejected / ${detail.usage.duplicateToolCallsSkipped} dup`
                          : "Pending"}
                      </p>
                    </div>
                    <div>
                      <p className="font-medium text-foreground">Termination</p>
                      <p>{detail.terminationReason ?? (isDetailActive ? "In progress" : "None")}</p>
                    </div>
                  </div>

                  {/* 5-Role Provider Attribution */}
                  <div className="rounded-lg border bg-muted/20 p-3">
                    <p className="mb-2 font-medium text-foreground">Provider Attribution</p>
                    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
                      <div>
                        <p className="text-[11px] uppercase tracking-wide">Configured</p>
                        <p className="font-medium text-foreground">
                          {formatProviderName(detail.configuredProvider, detail.model)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[11px] uppercase tracking-wide">Available</p>
                        <p className="font-medium text-foreground">
                          {statusQuery.data
                            ? `${statusQuery.data.configuredProvider} (${statusQuery.data.providerAvailability})`
                            : "Not checked"}
                        </p>
                      </div>
                      <div>
                        <p className="text-[11px] uppercase tracking-wide">Execution</p>
                        <p className="font-medium text-foreground">{executionProviderLabel}</p>
                      </div>
                      <div>
                        <p className="text-[11px] uppercase tracking-wide">Authoritative Report</p>
                        <p className="font-medium text-foreground">{authoritativeProviderLabel}</p>
                      </div>
                      <div>
                        <p className="text-[11px] uppercase tracking-wide">Fallback</p>
                        <p className="font-medium text-foreground">{fallbackProviderLabel}</p>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>

              {/* Fallback & Validation Diagnostics Callout */}
              {detail.fallbackUsed ? (
                <Card className="border-warning/40 bg-warning/5">
                  <CardContent className="space-y-2 p-4 text-xs">
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <AlertTriangle
                        className="size-4 shrink-0 text-warning-foreground"
                        aria-hidden="true"
                      />
                      <span>
                        Deterministic fallback synthesized the authoritative report (reason:{" "}
                        <code>{detail.fallbackReason ?? "fallback"}</code>).
                      </span>
                    </div>
                    {detail.report?.validationDiagnostics ? (
                      <div className="space-y-1 pl-6 text-muted-foreground">
                        <p>
                          Validation code:{" "}
                          <code>{detail.report.validationDiagnostics.reasonCode}</code>
                        </p>
                        {detail.report.validationDiagnostics.rejectedClaims.length > 0 ? (
                          <p>
                            Rejected claims:{" "}
                            <code>
                              {detail.report.validationDiagnostics.rejectedClaims.join(", ")}
                            </code>
                          </p>
                        ) : null}
                        {detail.report.validationDiagnostics.rejectedEvidenceRefs.length > 0 ? (
                          <p>
                            Rejected evidence refs:{" "}
                            <code>
                              {detail.report.validationDiagnostics.rejectedEvidenceRefs.join(", ")}
                            </code>
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              ) : null}

              {/* Prohibited Operations Boundary Notice */}
              {detail.report?.prohibitedCategories &&
              detail.report.prohibitedCategories.length > 0 ? (
                <Card className="border-destructive/30 bg-destructive/5">
                  <CardContent className="flex items-start gap-3 p-4 text-xs text-destructive">
                    <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="font-semibold">Read-Only Security Boundary Enforced</p>
                      <p>
                        Prohibited action categories rejected:{" "}
                        <code>{detail.report.prohibitedCategories.join(", ")}</code>.
                      </p>
                    </div>
                  </CardContent>
                </Card>
              ) : null}

              {/* Non-report terminal banners */}
              {detail.status === "cancelled" ? (
                <Card className="border-muted">
                  <CardContent className="flex items-center gap-3 p-5 text-sm text-muted-foreground">
                    <XCircle className="size-5 shrink-0" aria-hidden="true" />
                    <span>This investigation was cancelled by an authorized operator.</span>
                  </CardContent>
                </Card>
              ) : null}

              {detail.status === "timed_out" ? (
                <Card className="border-destructive/30">
                  <CardContent className="flex items-center gap-3 p-5 text-sm text-destructive">
                    <Clock className="size-5 shrink-0" aria-hidden="true" />
                    <span>
                      This investigation reached its configured timeout budget. Any collected
                      evidence before timeout is shown below.
                    </span>
                  </CardContent>
                </Card>
              ) : null}

              {detail.status === "failed" ? (
                <Card className="border-destructive/30">
                  <CardContent className="flex items-center gap-3 p-5 text-sm text-destructive">
                    <AlertTriangle className="size-5 shrink-0" aria-hidden="true" />
                    <span>
                      Investigation terminated without completion (
                      {detail.terminationReason ?? "execution_error"}).
                    </span>
                  </CardContent>
                </Card>
              ) : null}

              {/* Structured Incident Report */}
              {detail.report ? (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <CheckCircle2 className="size-4 text-primary" aria-hidden="true" />
                      Structured Incident Report
                    </CardTitle>
                    <CardDescription>{detail.report.executiveSummary}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-5 text-sm">
                    {detail.report.observedSymptoms.length > 0 ? (
                      <section className="space-y-2">
                        <h4 className="font-semibold">Observed Symptoms</h4>
                        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                          {detail.report.observedSymptoms.map((symptom, idx) => (
                            <li key={`${symptom}-${idx}`}>{symptom}</li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    <section className="space-y-2">
                      <h4 className="font-semibold">Validated Findings</h4>
                      <div className="space-y-2">
                        {detail.report.validatedFindings.map((finding) => (
                          <div
                            key={`${finding.claimId}-${finding.statement}`}
                            className="rounded-lg border p-3"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="outline">{finding.classification}</Badge>
                              <code className="text-xs text-muted-foreground">
                                {finding.claimId}
                              </code>
                            </div>
                            <p className="mt-1.5 text-foreground">{finding.statement}</p>
                            {finding.evidenceIds.length > 0 ? (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {finding.evidenceIds.map((evId) => (
                                  <Badge
                                    key={evId}
                                    variant="secondary"
                                    className="font-mono text-[11px]"
                                  >
                                    {evId}
                                  </Badge>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </section>

                    {detail.report.possibleContributingCauses.length > 0 ? (
                      <section className="space-y-2">
                        <h4 className="font-semibold">
                          Possible Contributing Causes (Non-Confirmed Hypotheses)
                        </h4>
                        <ul className="space-y-2">
                          {detail.report.possibleContributingCauses.map((item, idx) => (
                            <li key={idx} className="rounded-lg border bg-muted/30 p-3">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge variant="outline">{item.classification}</Badge>
                                {item.evidenceIds.map((evId) => (
                                  <Badge
                                    key={evId}
                                    variant="secondary"
                                    className="font-mono text-[11px]"
                                  >
                                    {evId}
                                  </Badge>
                                ))}
                              </div>
                              <p className="mt-1.5 text-muted-foreground">{item.statement}</p>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {detail.report.alternativeHypotheses.length > 0 ? (
                      <section className="space-y-2">
                        <h4 className="font-semibold">Alternative Hypotheses</h4>
                        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                          {detail.report.alternativeHypotheses.map((item, idx) => (
                            <li key={idx}>{item.statement}</li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {detail.report.missingEvidence.length > 0 ? (
                      <section className="space-y-2">
                        <h4 className="font-semibold">Missing Evidence &amp; Coverage Limits</h4>
                        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                          {detail.report.missingEvidence.map((gap, idx) => (
                            <li key={idx}>{gap}</li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {detail.report.recommendedActions.length > 0 ||
                    retrievedRunbooks.length > 0 ||
                    referencedOnlyRunbooks.length > 0 ? (
                      <section className="space-y-2">
                        <h4 className="font-semibold">
                          Recommended Human-Operated Actions &amp; Runbooks
                        </h4>
                        <div className="space-y-2">
                          {detail.report.recommendedActions.map((action) => (
                            <div key={action.actionId} className="rounded-lg border p-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium">{action.title}</span>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge variant="secondary">
                                    {action.kind === "monitoring"
                                      ? "Routine monitoring"
                                      : "Remediation"}
                                  </Badge>
                                  <Badge variant="outline">Human-operated only</Badge>
                                </div>
                              </div>
                              <p className="mt-1 text-xs text-muted-foreground">
                                {action.guidance}
                              </p>
                              {action.runbookId ? (
                                <div className="mt-2 inline-flex items-center gap-1.5 text-xs text-primary">
                                  <BookOpen className="size-3.5" aria-hidden="true" />
                                  <span>Runbook: {action.runbookId}</span>
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>

                        {retrievedRunbooks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            <span className="text-xs text-muted-foreground">
                              Retrieved via get_runbook:
                            </span>
                            {retrievedRunbooks.map((rb) => (
                              <Badge
                                key={`ret-${rb}`}
                                variant="outline"
                                className="border-primary/40 font-mono text-[11px] text-primary"
                              >
                                {rb}
                              </Badge>
                            ))}
                          </div>
                        ) : null}

                        {referencedOnlyRunbooks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            <span className="text-xs text-muted-foreground">
                              Registered runbook references:
                            </span>
                            {referencedOnlyRunbooks.map((rb) => (
                              <Badge
                                key={`ref-${rb}`}
                                variant="secondary"
                                className="font-mono text-[11px]"
                              >
                                {rb}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </section>
                    ) : null}

                    {detail.report.modelNote ? (
                      <section className="rounded-lg border border-dashed bg-muted/20 p-3">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                          <Sparkles className="size-3.5" aria-hidden="true" />
                          <span>Non-authoritative LLM note</span>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {detail.report.modelNote}
                        </p>
                      </section>
                    ) : null}
                  </CardContent>
                </Card>
              ) : null}

              {/* Tool Execution Timeline */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Terminal className="size-4 text-primary" aria-hidden="true" />
                    Auditable Execution Trace ({detail.trace.length} steps)
                  </CardTitle>
                  <CardDescription>
                    Observable planner/provider turns, bounded batch tool calls, rejections, and
                    remaining execution budget.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {detail.traceTruncated ? (
                    <div
                      role="status"
                      className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                    >
                      Execution trace reached persistence bounds; omitted steps are explicitly noted
                      in the terminal trace entry.
                    </div>
                  ) : null}

                  {detail.trace.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {isDetailActive
                        ? "Waiting for worker to record execution steps..."
                        : "No execution trace steps recorded."}
                    </p>
                  ) : (
                    <ol className="space-y-2.5">
                      {detail.trace.map((step) => (
                        <li key={step.stepNumber} className="rounded-lg border bg-card p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="outline">Step {step.stepNumber}</Badge>
                              <Badge variant="secondary">{step.kind}</Badge>
                              {step.batchIndex !== undefined ? (
                                <Badge variant="outline">Batch {step.batchIndex}</Badge>
                              ) : null}
                              {step.toolName ? (
                                <code className="font-mono font-semibold text-foreground">
                                  {step.toolName}
                                </code>
                              ) : null}
                              <Badge
                                variant="outline"
                                className={cn(
                                  step.outcome === "ok"
                                    ? "border-success/30 text-success"
                                    : step.outcome === "cancelled" || step.outcome === "deferred"
                                      ? "border-muted text-muted-foreground"
                                      : "border-warning/40 text-warning-foreground",
                                )}
                              >
                                {step.outcome}
                              </Badge>
                              {step.errorCode ? (
                                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                                  {step.errorCode}
                                </code>
                              ) : null}
                            </div>
                            <span className="text-muted-foreground">
                              iter {step.iteration} · {step.durationMs}ms · left:{" "}
                              {step.remainingToolCalls} tools
                            </span>
                          </div>
                          <p className="mt-1.5 break-words text-foreground">{step.message}</p>
                          {step.rejectedClaims && step.rejectedClaims.length > 0 ? (
                            <p className="mt-1 text-[11px] text-muted-foreground">
                              Rejected claims: <code>{step.rejectedClaims.join(", ")}</code>
                            </p>
                          ) : null}
                          {step.rejectedEvidenceRefs && step.rejectedEvidenceRefs.length > 0 ? (
                            <p className="mt-1 text-[11px] text-muted-foreground">
                              Rejected evidence refs:{" "}
                              <code>{step.rejectedEvidenceRefs.join(", ")}</code>
                            </p>
                          ) : null}
                          {step.evidenceIds.length > 0 ? (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {step.evidenceIds.map((evId) => (
                                <Badge
                                  key={evId}
                                  variant="secondary"
                                  className="font-mono text-[11px]"
                                >
                                  {evId}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  )}
                </CardContent>
              </Card>

              {/* Collected Evidence Cards */}
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Collected Operational Evidence ({detail.evidence.length})
                  </CardTitle>
                  <CardDescription>
                    Server-assigned timestamped observations collected from authorized read-only
                    tools.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {detail.evidenceTruncated ? (
                    <div
                      role="status"
                      className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                    >
                      Persisted evidence list was capped at storage bounds.
                    </div>
                  ) : null}

                  {detail.evidence.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No operational evidence collected yet.
                    </p>
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2">
                      {detail.evidence.map((ev) => (
                        <div key={ev.id} className="min-w-0 rounded-lg border p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <code className="break-all font-mono font-semibold">{ev.id}</code>
                            <Badge variant="outline">{ev.availability}</Badge>
                          </div>
                          <p className="mt-1 font-medium text-foreground">{ev.toolName}</p>
                          <p className="mt-1 break-words text-muted-foreground">{ev.summary}</p>
                          <p className="mt-2 text-[11px] text-muted-foreground">
                            Collected: {formatDateTime(ev.collectedAt)} · {ev.freshness}
                          </p>
                          {ev.limitations.length > 0 ? (
                            <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                              {ev.limitations.map((lim, idx) => (
                                <li key={idx}>Limit: {lim}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          ) : (
            <EmptyState
              title="No investigations selected"
              description="Submit an operational prompt above to run a bounded read-only investigation."
            />
          )}
        </div>

        {/* Investigation History Sidebar */}
        <div className="min-w-0 lg:col-span-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <History className="size-4 text-primary" aria-hidden="true" />
                Investigation History
              </CardTitle>
              <CardDescription>
                {historyQuery.data
                  ? `${historyQuery.data.total} recorded investigation(s)`
                  : "Recent operator investigations"}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {historyQuery.isPending ? (
                <p className="text-sm text-muted-foreground">Loading history...</p>
              ) : historyQuery.isError ? (
                <p className="text-sm text-destructive" role="alert">
                  Failed to load investigation history.
                </p>
              ) : historyQuery.data.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No operational investigations have been run yet.
                </p>
              ) : (
                historyQuery.data.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    className={cn(
                      "w-full rounded-lg border p-3 text-left transition-colors hover:bg-accent",
                      activeInvestigationId === item.id && "border-primary bg-accent/60",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <Badge variant="outline" className={statusBadgeClass(item.status)}>
                        {item.status}
                      </Badge>
                      <span className="text-[11px] text-muted-foreground">
                        {historySourceBadge(item)}
                      </span>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-xs font-medium text-foreground">
                      {item.question}
                    </p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {formatDateTime(item.createdAt)} · {item.toolCallsExecuted} tools
                    </p>
                  </button>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
