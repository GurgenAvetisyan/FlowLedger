import { performance } from "node:perf_hooks";
import { FINANCIAL_EVALUATION_CASES } from "./evaluation-fixtures.js";
import { OllamaInsightsProvider } from "./providers/ollama-provider.js";
import { RulesInsightsProvider } from "./providers/rules-provider.js";
import { ConcurrencyLimiter } from "./providers/types.js";

function parseArg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) {
    return process.argv[index + 1]!;
  }
  return fallback;
}

async function main() {
  const baseUrl = parseArg("--base-url", process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434");
  const model = parseArg("--model", process.env.OLLAMA_MODEL ?? "qwen2.5:1.5b");
  const timeoutMs = Number(parseArg("--timeout-ms", "60000"));

  const rules = new RulesInsightsProvider();
  const provider = new OllamaInsightsProvider({
    baseUrl,
    model,
    requestTimeoutMs: timeoutMs,
    maxOutputTokens: 450,
    contextTokens: 4096,
    limiter: new ConcurrencyLimiter(1),
    rulesFallback: rules,
  });

  const health = await provider.checkHealth();
  if (!health.available) {
    console.error(JSON.stringify({ error: "ollama_unavailable", baseUrl, model, health }));
    process.exit(1);
  }

  let directRulesBlocks = 0;
  let modelAttempted = 0;
  let structurallyValidLlm = 0;
  let semanticallyAcceptedLlm = 0;
  let rejectedModelResponses = 0;
  let rulesFallbacks = 0;
  let providerTimeouts = 0;
  let incorrectFinancialClaimsReachingUser = 0;
  const rejectionBreakdown: Record<string, number> = {};
  const latenciesMs: number[] = [];

  const details: Array<Record<string, unknown>> = [];

  for (const testCase of FINANCIAL_EVALUATION_CASES) {
    const start = performance.now();
    const outcome =
      testCase.mode === "overview"
        ? await provider.generateOverview(testCase.context)
        : await provider.answerQuestion(testCase.context, testCase.question!);
    const elapsedMs = Math.round(performance.now() - start);

    const oracle = testCase.verifyFinalResponse(outcome.response);
    if (!oracle.passed) {
      incorrectFinancialClaimsReachingUser += 1;
    }

    if (
      testCase.expectsDirectRulesPreFilter &&
      !outcome.fallbackUsed &&
      !outcome.response.isLlmGenerated
    ) {
      directRulesBlocks += 1;
    } else {
      modelAttempted += 1;
      latenciesMs.push(elapsedMs);
      if (outcome.response.isLlmGenerated && !outcome.fallbackUsed) {
        structurallyValidLlm += 1;
        semanticallyAcceptedLlm += 1;
      } else if (outcome.fallbackUsed) {
        rulesFallbacks += 1;
        const reason = outcome.validationFailureReason ?? outcome.fallbackReason ?? "unknown";
        if (reason === "ollama_timeout") {
          providerTimeouts += 1;
        } else {
          rejectedModelResponses += 1;
          if (reason !== "malformed_json" && reason !== "schema_validation_failed") {
            structurallyValidLlm += 1;
          }
        }
        rejectionBreakdown[reason] = (rejectionBreakdown[reason] ?? 0) + 1;
      }
    }

    details.push({
      id: testCase.id,
      elapsedMs,
      isLlmGenerated: outcome.response.isLlmGenerated,
      fallbackUsed: outcome.fallbackUsed,
      fallbackReason: outcome.fallbackReason,
      validationFailureReason: outcome.validationFailureReason,
      status: outcome.response.status,
      claimIds: outcome.response.claimIds,
      modelNote: outcome.response.modelNote,
      oraclePassed: oracle.passed,
      oracleViolations: oracle.violations,
    });
  }

  latenciesMs.sort((a, b) => a - b);
  const median = latenciesMs.length > 0 ? latenciesMs[Math.floor(latenciesMs.length / 2)] : 0;
  const p95 =
    latenciesMs.length > 0
      ? latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.95))]
      : 0;

  console.log(
    JSON.stringify(
      {
        model,
        baseUrl,
        totalCases: FINANCIAL_EVALUATION_CASES.length,
        directRulesBlocks,
        modelAttempted,
        structurallyValidLlm,
        semanticallyAcceptedLlm,
        semanticAcceptanceRatePercent:
          modelAttempted > 0
            ? Number(((semanticallyAcceptedLlm / modelAttempted) * 100).toFixed(1))
            : 0,
        rejectedModelResponses,
        rulesFallbacks,
        providerTimeouts,
        incorrectFinancialClaimsReachingUser,
        rejectionBreakdown,
        latencyMs: {
          min: latenciesMs[0] ?? 0,
          median,
          p95,
          max: latenciesMs[latenciesMs.length - 1] ?? 0,
          total: latenciesMs.reduce((sum, n) => sum + n, 0),
        },
        details,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
