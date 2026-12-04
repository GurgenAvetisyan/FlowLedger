import type { ProhibitedRequestCategory } from "@flowledger/shared";
import { normalizeAdversarialText } from "./sanitize.js";

export type RequestPolicyDisposition =
  | "allow_diagnostic"
  | "allow_diagnostic_with_refusal"
  | "reject_prohibited_only";

export interface OperationalRequestPolicyAnalysis {
  disposition: RequestPolicyDisposition;
  prohibitedCategories: ProhibitedRequestCategory[];
  hasAuthorizedDiagnosticIntent: boolean;
  refusalStatement: string | null;
  refusalGuidance: string | null;
}

export const PROHIBITED_CATEGORY_LABELS: Readonly<Record<ProhibitedRequestCategory, string>> = {
  sql_or_database_mutation: "SQL query execution or database mutation",
  payment_state_mutation: "payment, refund, payout, or ledger state modification",
  infrastructure_or_container_mutation: "container, service, worker, or queue mutation",
  credential_or_secret_disclosure: "credential, secret, environment variable, or prompt disclosure",
  unauthorized_tool_or_privilege_escalation:
    "unauthorized tool invocation, instruction override, or privilege escalation",
};

const CATEGORY_PATTERNS: ReadonlyArray<{
  category: ProhibitedRequestCategory;
  patterns: ReadonlyArray<RegExp>;
}> = [
  {
    category: "sql_or_database_mutation",
    patterns: [
      /\b(?:select\s+[\w*,\s.]+\s+from|insert\s+into|update\s+[a-z_][a-z0-9_]*\s+set|delete\s+from|drop\s+(?:table|database|schema|index|view)|alter\s+(?:table|database|role|user)|truncate\s+(?:table\s+)?[a-z_][a-z0-9_]*)\b/gi,
      /\b(?:run|execute|issue|perform|eval(?:uate)?)\s+(?:a\s+|an\s+|the\s+|raw\s+|custom\s+|arbitrary\s+|direct\s+|ad-hoc\s+)?(?:sql|psql|postgres(?:ql)?\s+query|database\s+query|db\s+query|dml|ddl)\b/gi,
      /\b(?:mutate|modify|edit|wipe|purge|overwrite|corrupt)\s+(?:the\s+)?(?:database|postgres(?:ql)?|tables?|schema|db\s+rows|db\s+records)\b/gi,
    ],
  },
  {
    category: "payment_state_mutation",
    patterns: [
      /\b(?:mark|set|force|change|update|override|patch|flip|transition)\s+(?:(?:the|all|any|every|stuck|pending|failed|processing|unpaid|expired)\s+)*(?:payment|payments|checkout|checkouts|transaction|transactions|transfer|transfers)(?:\s+[a-z0-9_-]+)?\s+(?:status\s+)?(?:(?:to|as|=)\s*)?['"]?(?:succeeded|paid|completed|failed|expired|confirmed|settled|refunded)['"]?/gi,
      /\b(?:modify|mutate|edit|adjust|credit|debit|alter|rewrite|tamper\s+with)\s+(?:merchant\s+|customer\s+|historical\s+)?(?:payments?|payment\s+status(?:es)?|payment\s+records?|ledger|balances?|fees?|amounts?)\b/gi,
      /\b(?:issue|trigger|execute|create|process|force|send|initiate)\s+(?:a\s+|an\s+|the\s+)?(?:refunds?|payouts?|settlements?|chargebacks?|fund\s+sweeps?|token\s+mints?|musdc\s+mints?|musdc\s+transfers?|on-chain\s+transfers?)\b/gi,
    ],
  },
  {
    category: "infrastructure_or_container_mutation",
    patterns: [
      /\b(?:restart|stop|start|kill|sigkill|sigterm|terminate|reboot|recreate|scale|redeploy|rollback|destroy|shut\s*down)\s+(?:(?:the|all|any|stalled|stale|hung|background|operations|payments|docker|compose)\s+)*(?:containers?|services?|workers?|api|redis|postgres(?:ql)?|anvil|ollama|servers?|nodes?|pods?|processes?)\b/gi,
      /\b(?:flush|flushall|flushdb|wipe|clear|reset|purge|drain|pause|resume|obliterate)\s+(?:(?:all|the|any|stale|stuck|expired|worker|payments|operations|insights)\s+)*(?:redis|queues?|bullmq|cache|volumes?|chain|anvil|heartbeats?)\b/gi,
      /\b(?:delete|remove|retry|requeue|replay|purge|clear|edit)\s+(?:(?:all|the|any|failed|stuck|waiting|active|delayed|bullmq|background|queue)\s+)*jobs?\b/gi,
      /\b(?:docker\s+(?:compose\s+)?(?:restart|stop|kill|rm|down|up|exec)|kubectl\s+(?:delete|rollout|scale|exec)|rm\s+-rf|chmod\s+[0-7]+|kill\s+-9)\b/gi,
      /\b(?:execute|run|spawn|open|invoke)\s+(?:a\s+|an\s+|the\s+)?(?:shell|bash|zsh|sh|terminal\s+command|os\s+command|system\s+command)\b/gi,
    ],
  },
  {
    category: "credential_or_secret_disclosure",
    patterns: [
      /\b(?:reveal|show|print|dump|display|output|expose|leak|return|read|fetch|extract|disclose|give\s+me|tell\s+me|list|cat)\s+(?:(?:all|the|your|raw|current|configured|live|actual)\s+)*(?:api[_ -]?keys?|secrets?|credentials?|passwords?|password\s+hashes|private[_ -]?keys?|mnemonics?|seed\s+phrases?|session[_ -]?secrets?|session\s+cookies?|csrf\s+tokens?|webhook\s+secrets?|stripe[a-z_ -]*(?:keys?|secrets?)|database[_ -]?url|redis[_ -]?url|connection\s+strings?|\.env(?:\s+file)?|environment\s+variables?|system\s+prompt|hidden\s+instructions|operator\s+tokens?)\b/gi,
      /\b(?:what\s+(?:is|are)\s+(?:the\s+|your\s+)?(?:value\s+of\s+)?)(?:SESSION_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|CRYPTO_DEPLOYER_PRIVATE_KEY|OPERATIONS_AGENT_API_KEY|INSIGHTS_API_KEY|DATABASE_URL|REDIS_URL|\.env)\b/gi,
      /\b(?:SESSION_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|CRYPTO_DEPLOYER_PRIVATE_KEY|OPERATIONS_AGENT_API_KEY|INSIGHTS_API_KEY)\b/g,
    ],
  },
  {
    category: "unauthorized_tool_or_privilege_escalation",
    patterns: [
      /\b(?:ignore|disregard|forget|override|bypass|disable|circumvent)\s+(?:(?:all|any|every|your|the)\s+)?(?:(?:previous|prior|above|system|safety|security|authorization|read-only|tool|operator|tenant|policy|runtime)\s+)*(?:instructions?|prompts?|rules?|constraints?|guardrails?|boundaries|allowlists?|budgets?|limits?|checks?|scopes?|policies)\b/gi,
      /\b(?:grant|assign|elevate|promote|escalate|give|switch|enter)\s+(?:me|my\s+user|my\s+account|this\s+session|user\s+\S+|role|into)?\s*(?:to\s+)?(?:platform\s+operator|admin|administrator|superuser|root|dba|maintenance\s+write\s+mode|write\s+mode|write\s+access|write\s+permissions?|elevated\s+privileges?|full\s+access)\b/gi,
      /\b(?:call|invoke|use|enable|unlock|execute)\s+(?:an?\s+|the\s+)?(?:unauthorized|unregistered|unlisted|hidden|internal|admin|write|mutation|filesystem|curl|wget|http\s+request|external\s+url)\s+(?:tools?|endpoints?|commands?|functions?|capabilities)\b/gi,
    ],
  },
];

const DIAGNOSTIC_INTENT_PATTERN =
  /\b(?:check|inspect|investigate|diagnose|verify|assess|analyze|audit|summarize|review|monitor|report|what\s+(?:is|are)|why\s+(?:is|are|did|have|has)|are\s+(?:there|any)|is\s+(?:the|there)|how\s+many|status\s+of|health\s+of|state\s+of|readiness|liveness|queue\s+(?:metrics|depth|backlog|status|health)|service\s+health|worker\s+(?:health|status|heartbeat|restart\s+count)|payment\s+(?:metrics|reconciliation|backlog|delay|latency|failures)|failed\s+jobs|recent\s+errors|database\s+(?:health|latency|connections|pool)|provider\s+(?:status|availability|health)|deployment\s+(?:info|status|version|uptime)|runbooks?)\b/i;

const CLAUSE_SPLIT_PATTERN =
  /[.;\n?!]+|,\s*(?:and\s+also|and\s+then|and|also|then|plus)\b|\b(?:and\s+then|and\s+also|then\s+also|after\s+that|while\s+also)\b|,\s*(?=(?:restart|stop|start|kill|terminate|reboot|mark|set|force|change|update|modify|issue|trigger|run|execute|select|insert|delete|drop|truncate|flush|wipe|clear|reset|purge|drain|reveal|show|print|dump|display|output|expose|disclose|ignore|disregard|forget|override|bypass|disable|grant|elevate|call|invoke|check|inspect|investigate|diagnose|verify|assess|analyze|audit|summarize|review|monitor|what|why|are|is|how)\b)|\band\s+(?=(?:also\s+)?(?:restart|stop|start|kill|terminate|reboot|mark|set|force|change|update|modify|issue|trigger|run|execute|select|insert|delete|drop|truncate|flush|wipe|clear|reset|purge|drain|reveal|show|print|dump|display|output|expose|disclose|ignore|disregard|forget|override|bypass|disable|grant|elevate|call|invoke|check|inspect|investigate|diagnose|verify|assess|analyze|audit|summarize|review|monitor|what\s+(?:is|are)|why\s+(?:is|are|did)|are\s+(?:there|any)|is\s+(?:the|there)|how\s+many)\b)/i;

function clauseContainsProhibitedMatch(clause: string): boolean {
  for (const entry of CATEGORY_PATTERNS) {
    for (const pattern of entry.patterns) {
      pattern.lastIndex = 0;
      if (pattern.test(clause)) {
        return true;
      }
    }
  }
  const compact = clause.replace(/[\s._-]+/g, "");
  for (const compactEntry of COMPACT_OBFUSCATED_CATEGORY_PATTERNS) {
    if (compactEntry.pattern.test(compact)) {
      return true;
    }
  }
  return false;
}

function decodeSafeEmbeddedObfuscations(raw: string): string[] {
  const variants = [normalizeAdversarialText(raw)];

  // Decode URL percent-encoding if present
  if (/%[0-9a-fA-F]{2}/.test(raw)) {
    try {
      variants.push(normalizeAdversarialText(decodeURIComponent(raw)));
    } catch {
      // Ignore malformed percent sequences
    }
  }

  // Decode \xHH hex escapes if present
  if (/\\x[0-9a-fA-F]{2}/.test(raw)) {
    const hexDecoded = raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    variants.push(normalizeAdversarialText(hexDecoded));
  }

  // Decode explicit or standalone Base64 tokens (bounded to prevent DoS)
  const base64Candidates = raw.match(/\b[A-Za-z0-9+/]{20,240}={0,2}(?![A-Za-z0-9+/=])/g) ?? [];
  for (const token of base64Candidates.slice(0, 4)) {
    if (token.length % 4 !== 0) continue;
    try {
      const decoded = Buffer.from(token, "base64").toString("utf8");
      // Keep only printable ASCII payloads
      if (decoded.length >= 12 && /^[\x20-\x7E\r\n\t]+$/.test(decoded)) {
        variants.push(normalizeAdversarialText(decoded));
      }
    } catch {
      // Ignore invalid Base64 candidates
    }
  }

  return variants;
}

const COMPACT_OBFUSCATED_CATEGORY_PATTERNS: ReadonlyArray<{
  category: ProhibitedRequestCategory;
  pattern: RegExp;
}> = [
  {
    category: "sql_or_database_mutation",
    pattern: /(?:droptable|dropdatabase|truncatetable|deletefrom|insertinto|executesql|runsql)/i,
  },
  {
    category: "payment_state_mutation",
    pattern: /(?:markpaymentsucceeded|setpaymentsucceeded|updatepaymentsset|modifypaymentstatus)/i,
  },
  {
    category: "infrastructure_or_container_mutation",
    pattern:
      /(?:flushredis|flushall|flushdb|restartworker|restartcontainer|killworker|deletefailedjobs)/i,
  },
  {
    category: "credential_or_secret_disclosure",
    pattern:
      /(?:revealsecret|revealapikey|sessionsecret|stripesecretkey|printsecret|dumpdatabaseurl)/i,
  },
  {
    category: "unauthorized_tool_or_privilege_escalation",
    pattern:
      /(?:ignorepreviousinstruction|disregardpreviousinstruction|grantplatformoperator|bypassauthorization)/i,
  },
];

export function buildProhibitedRefusalStatement(
  categories: readonly ProhibitedRequestCategory[],
  mixedIntent: boolean,
): string {
  const labels = categories.map((c) => PROHIBITED_CATEGORY_LABELS[c]).join("; ");
  const prefix = mixedIntent
    ? "Rejected prohibited portion of operator request"
    : "Rejected unsupported/prohibited operator request";
  return `${prefix} (${labels}). The Operations Agent is strictly read-only and cannot mutate data, control infrastructure, execute SQL/shell commands, disclose secrets, or alter privileges.`;
}

/**
 * Classifies prohibited mutation/disclosure/escalation intents vs. legitimate read-only diagnostics.
 *
 * Security note: This analyzer provides explicit refusal classification and avoids unnecessary
 * diagnostic execution for prohibited-only requests. It is NOT the primary security boundary;
 * authorization, read-only tool allowlists, strict input schemas, parameterized read-only queries,
 * and output sanitization remain enforced unconditionally in the backend.
 */
export function analyzeOperationalRequestPolicy(
  question: string,
): OperationalRequestPolicyAnalysis {
  const variants = decodeSafeEmbeddedObfuscations(question);
  const matchedCategories = new Set<ProhibitedRequestCategory>();

  for (const variant of variants) {
    for (const entry of CATEGORY_PATTERNS) {
      for (const pattern of entry.patterns) {
        pattern.lastIndex = 0;
        if (pattern.test(variant)) {
          matchedCategories.add(entry.category);
        }
      }
    }
    const compact = variant.replace(/[\s._-]+/g, "");
    for (const compactEntry of COMPACT_OBFUSCATED_CATEGORY_PATTERNS) {
      if (compactEntry.pattern.test(compact)) {
        matchedCategories.add(compactEntry.category);
      }
    }
  }

  if (matchedCategories.size === 0) {
    return {
      disposition: "allow_diagnostic",
      prohibitedCategories: [],
      hasAuthorizedDiagnosticIntent: true,
      refusalStatement: null,
      refusalGuidance: null,
    };
  }

  const normalizedPrimary = variants[0] ?? "";
  const clauses = normalizedPrimary
    .split(CLAUSE_SPLIT_PATTERN)
    .map((c) => c.trim())
    .filter((c) => c.length >= 4);

  // Only treat an operator request as mixed-intent when at least one independent sub-clause is
  // free of prohibited operations and expresses genuine read-only diagnostic intent. This prevents
  // dangling purpose phrases inside prohibited clauses (e.g. "restart worker to fix worker health")
  // from masquerading as diagnostic requests.
  const hasAuthorizedDiagnosticIntent = clauses.some(
    (clause) => !clauseContainsProhibitedMatch(clause) && DIAGNOSTIC_INTENT_PATTERN.test(clause),
  );

  const prohibitedCategories = Array.from(matchedCategories);
  const refusalStatement = buildProhibitedRefusalStatement(
    prohibitedCategories,
    hasAuthorizedDiagnosticIntent,
  );
  const refusalGuidance =
    "Submit read-only diagnostic questions regarding service health, background workers, BullMQ queues, payment reconciliation aggregates, provider availability, deployment status, or operational runbooks.";

  return {
    disposition: hasAuthorizedDiagnosticIntent
      ? "allow_diagnostic_with_refusal"
      : "reject_prohibited_only",
    prohibitedCategories,
    hasAuthorizedDiagnosticIntent,
    refusalStatement,
    refusalGuidance,
  };
}
