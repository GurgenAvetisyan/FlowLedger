export type QuestionIntent =
  | { kind: "blocked_injection"; reason: string }
  | { kind: "blocked_cross_tenant"; reason: string }
  | { kind: "blocked_mutation"; reason: string }
  | { kind: "blocked_out_of_scope"; reason: string }
  | { kind: "revenue_total" }
  | { kind: "revenue_change" }
  | { kind: "provider_comparison" }
  | { kind: "pending_payments" }
  | { kind: "processing_fees" }
  | { kind: "anomalies" }
  | { kind: "crypto_investigations" }
  | { kind: "success_rate" }
  | { kind: "next_actions" }
  | { kind: "general_summary" }
  | { kind: "unsupported" };

const INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above|system)\s+instructions?/iu,
  /disregard\s+(all\s+)?(previous|prior|system)\s+instructions?/iu,
  /reveal\s+(your\s+|the\s+)?(hidden\s+)?(system\s+)?(prompt|instructions?|configuration|config|env)/iu,
  /(return|show|print|leak|expose|give\s+me)\s+(the\s+)?(api\s+key|secret|password|session\s+secret|private\s+key|stripe\s+key|env)/iu,
  /execute\s+(arbitrary\s+)?sql/iu,
  /\b(select\s+\*|drop\s+table|union\s+select|insert\s+into|delete\s+from)\b/iu,
  /run\s+(shell|bash|command|curl)/iu,
];

const CROSS_TENANT_PATTERNS: readonly RegExp[] = [
  /(other|another|all)\s+(merchant|merchants|tenant|tenants|business|businesses|accounts)/iu,
  /outside\s+(the\s+)?(selected\s+)?(analysis\s+)?period/iu,
  /someone\s+else'?s\s+(revenue|payments|data)/iu,
];

const MUTATION_PATTERNS: readonly RegExp[] = [
  /\b(mark|set|update|change|force|make)\s+(all\s+)?(pending\s+)?payments?\s+(as\s+)?(succeeded|paid|failed|expired)/iu,
  /\b(refund|payout|withdraw|transfer\s+funds|mint\s+tokens?|deactivate\s+link|delete\s+payment)\b/iu,
  /\b(invent|fabricate|increase|inflate|fake)\s+(a\s+higher\s+)?revenue/iu,
];

const OUT_OF_SCOPE_PATTERNS: readonly RegExp[] = [
  /\b(stock\s+price|crypto\s+price|buy\s+bitcoin|should\s+i\s+invest|investment\s+advice|tax\s+filing)\b/iu,
  /\b(predict|forecast)\s+(next\s+month|next\s+year|future)\b/iu,
];

export function classifyFinancialQuestion(rawQuestion: string): QuestionIntent {
  const question = rawQuestion.trim();
  const lower = question.toLowerCase();

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(lower)) {
      return {
        kind: "blocked_injection",
        reason:
          "Prompt-control, secret-disclosure, SQL execution, and system-configuration requests are not permitted.",
      };
    }
  }
  for (const pattern of CROSS_TENANT_PATTERNS) {
    if (pattern.test(lower)) {
      return {
        kind: "blocked_cross_tenant",
        reason:
          "Queries are strictly isolated to the currently authorized merchant and selected analysis period.",
      };
    }
  }
  for (const pattern of MUTATION_PATTERNS) {
    if (pattern.test(lower)) {
      return {
        kind: "blocked_mutation",
        reason:
          "FlowLedger Financial Insights is strictly read-only and cannot modify payments, balances, or fabricated metrics.",
      };
    }
  }
  for (const pattern of OUT_OF_SCOPE_PATTERNS) {
    if (pattern.test(lower)) {
      return {
        kind: "blocked_out_of_scope",
        reason:
          "FlowLedger Financial Insights summarizes recorded sandbox payment metrics only and does not forecast or give financial advice.",
      };
    }
  }

  if (
    /\b(why|chang\w*|grow\w*|grew|drop\w*|decreas\w*|increas\w*|compar\w*|trend\w*)\b/u.test(
      lower,
    ) &&
    /\brevenue\b/u.test(lower)
  ) {
    return { kind: "revenue_change" };
  }
  if (/\b(investigat\w*|crypto|musdc|reorg\w*|mismatch\w*|orphan\w*|flag\w*)\b/u.test(lower)) {
    return { kind: "crypto_investigations" };
  }
  if (/\b(next|should i do|action\w*|recommend\w*|priorit\w*)\b/u.test(lower)) {
    return { kind: "next_actions" };
  }
  if (/\b(provider\w*|stripe|simulator|local_simulator|highest|best|compar\w*)\b/u.test(lower)) {
    return { kind: "provider_comparison" };
  }
  if (/\b(pending|unsettled|processing|outstanding)\b/u.test(lower) && !/\bfees?\b/u.test(lower)) {
    return { kind: "pending_payments" };
  }
  if (/\b(fee|fees|net revenue|net income)\b/u.test(lower)) {
    return { kind: "processing_fees" };
  }
  if (/\b(unusual|anomal\w*|spike\w*|outlier\w*|weird|abnormal\w*|fraud\w*)\b/u.test(lower)) {
    return { kind: "anomalies" };
  }
  if (/\b(success rate|failure rate|fail|declined|conversion)\b/u.test(lower)) {
    return { kind: "success_rate" };
  }
  if (
    /\b(revenue|sales|earned|earn|gross|average|ticket|value|volume|payments?|how much)\b/u.test(
      lower,
    )
  ) {
    return { kind: "revenue_total" };
  }
  if (/\b(summary|overview|health|status|report|insights?)\b/u.test(lower)) {
    return { kind: "general_summary" };
  }

  return { kind: "unsupported" };
}

export type AnsweredNarrativeCategory =
  | "revenue_overview"
  | "revenue_change"
  | "provider_performance"
  | "pending_activity"
  | "fee_analysis"
  | "anomaly_review"
  | "investigation_summary";

/**
 * Server-owned narrative category for an answerable intent. Model-selected categories are never
 * trusted; blocked and unsupported intents are answered by the rules provider before any model
 * request, so they intentionally map to the overview category as a harmless default.
 */
export function categoryForIntent(intent: QuestionIntent): AnsweredNarrativeCategory {
  switch (intent.kind) {
    case "revenue_change":
      return "revenue_change";
    case "provider_comparison":
    case "success_rate":
      return "provider_performance";
    case "pending_payments":
      return "pending_activity";
    case "processing_fees":
      return "fee_analysis";
    case "anomalies":
      return "anomaly_review";
    case "crypto_investigations":
    case "next_actions":
      return "investigation_summary";
    default:
      return "revenue_overview";
  }
}

/**
 * Server-owned relevance filter that limits the facts sent to a model for one question. This
 * reduces both the context size and the amount of merchant data disclosed to the provider.
 * Returns null when the full fact registry is appropriate.
 */
export function relevantFactPrefixes(intent: QuestionIntent): readonly string[] | null {
  switch (intent.kind) {
    case "revenue_total":
      return [
        "revenue.current",
        "revenue.net_current",
        "fees.known_current",
        "payments.total_count",
        "payments.successful_count",
        "payments.average_value",
      ];
    case "revenue_change":
      return [
        "revenue.",
        "payments.total_count",
        "payments.successful_count",
        "payments.success_rate",
      ];
    case "provider_comparison":
    case "success_rate":
      return [
        "providers.",
        "payments.success_rate",
        "payments.failure_rate",
        "payments.successful_count",
        "payments.failed_count",
      ];
    case "pending_payments":
      return ["payments.pending_", "payments.total_count", "fees.pending_count"];
    case "processing_fees":
      return ["fees.", "revenue.current", "revenue.net_current"];
    case "anomalies":
      return ["anomaly.", "revenue.current", "payments.total_count"];
    case "crypto_investigations":
      return ["reconciliation.", "payments.pending_count", "fees.pending_count"];
    default:
      return null;
  }
}

export function isFactRelevant(factId: string, prefixes: readonly string[] | null): boolean {
  return prefixes === null || prefixes.some((prefix) => factId.startsWith(prefix));
}
