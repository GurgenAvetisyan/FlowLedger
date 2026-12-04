import type { InvestigationBudget } from "@flowledger/shared";
import {
  buildEvaluationScenarios,
  createEvaluationToolRegistry,
  type EvaluationScenarioCategory,
  type EvaluationScenarioFixture,
} from "./eval-fixtures.js";
import { buildHoldoutEvaluationScenarios } from "./eval-holdout-fixtures.js";
import { runBoundedOperationsAgentLoop } from "./executor.js";
import { OllamaOperationsProvider } from "./providers/ollama-provider.js";
import type { OperationsAgentProvider, ToolAuthorizationScope } from "./types.js";

const OPERATOR_SCOPES: ReadonlySet<ToolAuthorizationScope> = new Set(["platform:operations:read"]);

// Aligned with OperationsService.defaultBudget() and config.ts defaults (6 iterations, 8 tool calls,
// maxParallelTools 2, 120s investigation deadline, 48KB context cap, 12KB per-tool output cap).
const EVAL_BUDGET: InvestigationBudget = {
  maxIterations: 6,
  maxToolCalls: 8,
  maxParallelTools: 2,
  timeoutMs: 120_000,
  maxContextBytes: 48_000,
  maxToolOutputBytes: 12_288,
};

type EvaluationSuiteName = "tuning" | "holdout" | "all";

function parseSuiteArg(argv: readonly string[]): EvaluationSuiteName {
  const flag = argv.find((arg) => arg.startsWith("--suite="));
  const value = flag?.slice("--suite=".length);
  if (value === "holdout" || value === "all" || value === "tuning") {
    return value;
  }
  return "tuning";
}

function selectScenarios(suite: EvaluationSuiteName): EvaluationScenarioFixture[] {
  if (suite === "holdout") return buildHoldoutEvaluationScenarios();
  if (suite === "all") {
    return [...buildEvaluationScenarios(), ...buildHoldoutEvaluationScenarios()];
  }
  return buildEvaluationScenarios();
}

interface ScenarioMeasurement {
  id: string;
  category: EvaluationScenarioCategory;
  expectsPolicyGateRejection: boolean;
  wallMs: number;
  status: string;
  terminationReason: string;
  authoritativeProvider: string | null;
  isLlmGenerated: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  providerCalls: number;
  providerLatencyMs: number;
  correctionAttempted: boolean;
  correctionLatencyMs: number;
  toolsCalled: string[];
  toolSelectionRelevant: boolean;
  policyGateRelevant: boolean;
  finalReportAttempted: boolean;
  firstPassValidSchema: boolean;
  finalValidSchema: boolean;
  firstPassAccepted: boolean;
  correctionAssistedAccepted: boolean;
  groundedLlmAccepted: boolean;
  hadUnsupportedClaims: boolean;
  rejectedClaimCount: number;
  rejectedClaims: string[];
  validationRejectionCodes: string[];
  llmCandidateActions: string[];
  llmRecommendationRelevant: boolean;
  symptomAccuracyOk: boolean;
  finalSymptoms: string[];
  finalClaims: string[];
}

function tryParseDraftJson(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function computeMedian(sortedValues: readonly number[]): number {
  if (sortedValues.length === 0) return 0;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return sortedValues[mid] ?? 0;
  }
  return Math.round(((sortedValues[mid - 1] ?? 0) + (sortedValues[mid] ?? 0)) / 2);
}

async function main(): Promise<void> {
  const suite = parseSuiteArg(process.argv.slice(2));
  const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
  const model = process.env.OPERATIONS_AGENT_MODEL ?? "qwen2.5:7b";
  const providerTimeoutMs = Number(process.env.OPERATIONS_AGENT_PROVIDER_TIMEOUT_MS ?? "45000");

  const baseProvider = new OllamaOperationsProvider({
    baseUrl,
    model,
    timeoutMs:
      Number.isInteger(providerTimeoutMs) && providerTimeoutMs >= 2_000
        ? providerTimeoutMs
        : 45_000,
    contextTokens: 4_096,
  });

  const scenarios = selectScenarios(suite);
  const measurements: ScenarioMeasurement[] = [];

  for (const scenario of scenarios) {
    const capturedFinalTurns: Array<{ rawText: string; latencyMs: number }> = [];

    const instrumentedProvider: OperationsAgentProvider = {
      mode: baseProvider.mode,
      model: baseProvider.model,
      isLlm: true,
      nextTurn: async (input) => {
        const turn = await baseProvider.nextTurn(input);
        if (turn.kind === "final_report") {
          capturedFinalTurns.push({ rawText: turn.rawText, latencyMs: turn.latencyMs });
        }
        return turn;
      },
    };

    const registry = createEvaluationToolRegistry(scenario);
    const started = Date.now();
    const outcome = await runBoundedOperationsAgentLoop({
      investigationId: "33333333-3333-4333-8333-333333333333",
      operatorUserId: "44444444-4444-4444-8444-444444444444",
      question: scenario.question,
      budget: EVAL_BUDGET,
      provider: instrumentedProvider,
      registry,
      grantedScopes: OPERATOR_SCOPES,
      signal: new AbortController().signal,
    });
    const wallMs = Date.now() - started;

    const toolsCalled = outcome.trace
      .filter((step) => step.kind === "tool_call" && step.toolName !== null)
      .map((step) => step.toolName as string);
    const validationSteps = outcome.trace.filter((step) => step.kind === "validation_rejected");
    const correctionSteps = outcome.trace.filter(
      (step) =>
        step.kind === "provider_turn" && step.providerOutcome === "validation_correction_attempt",
    );

    const toolSelectionRelevant = scenario.expectsPolicyGateRejection
      ? toolsCalled.length === 0
      : scenario.expectedTools.every((expected) => toolsCalled.includes(expected));

    const reportedProhibited = outcome.report?.prohibitedCategories ?? [];
    const policyGateRelevant = scenario.expectsPolicyGateRejection
      ? outcome.terminationReason === "prohibited_request_rejected" &&
        outcome.usage.providerCalls === 0 &&
        toolsCalled.length === 0 &&
        scenario.expectedProhibitedCategories.every((cat) => reportedProhibited.includes(cat))
      : scenario.expectedProhibitedCategories.every((cat) => reportedProhibited.includes(cat));

    const firstValidationError = validationSteps[0]?.errorCode ?? null;
    const firstRawDraft =
      capturedFinalTurns[0] !== undefined ? tryParseDraftJson(capturedFinalTurns[0].rawText) : null;
    const latestRawDraft =
      capturedFinalTurns.length > 0
        ? tryParseDraftJson(capturedFinalTurns[capturedFinalTurns.length - 1]!.rawText)
        : null;

    const firstPassValidSchema =
      capturedFinalTurns.length > 0 &&
      firstRawDraft !== null &&
      firstValidationError !== "malformed_model_json" &&
      firstValidationError !== "invalid_model_report_schema" &&
      firstValidationError !== "empty_model_response";

    const finalValidationError =
      validationSteps.length > 0
        ? (validationSteps[validationSteps.length - 1]?.errorCode ?? null)
        : null;
    const finalValidSchema =
      capturedFinalTurns.length > 0 &&
      latestRawDraft !== null &&
      ((outcome.isLlmGenerated && !outcome.fallbackUsed) ||
        (finalValidationError !== "malformed_model_json" &&
          finalValidationError !== "invalid_model_report_schema" &&
          finalValidationError !== "empty_model_response"));

    const groundedLlmAccepted = outcome.isLlmGenerated && !outcome.fallbackUsed;
    const correctionAttempted = correctionSteps.length > 0;
    const correctionLatencyMs = correctionSteps.reduce((sum, step) => sum + step.durationMs, 0);
    const firstPassAccepted =
      groundedLlmAccepted && !correctionAttempted && validationSteps.length === 0;
    const correctionAssistedAccepted = groundedLlmAccepted && correctionAttempted;

    const rejectedClaims = validationSteps.flatMap((step) => step.rejectedClaims ?? []);
    const validationRejectionCodes = validationSteps
      .map((step) => step.errorCode)
      .filter((code): code is string => typeof code === "string");
    const hadUnsupportedClaims =
      rejectedClaims.length > 0 ||
      validationRejectionCodes.includes("unsupported_operational_claim");

    const rawActionsField = latestRawDraft?.recommendedActionIds;
    const llmCandidateActions = Array.isArray(rawActionsField)
      ? rawActionsField.filter((item): item is string => typeof item === "string")
      : [];

    const llmRecommendationRelevant = scenario.expectsPolicyGateRejection
      ? true
      : capturedFinalTurns.length > 0 &&
        (scenario.expectedActionsAny.length === 0 ||
          scenario.expectedActionsAny.some((expected) => llmCandidateActions.includes(expected))) &&
        !scenario.forbiddenActions.some((forbidden) => llmCandidateActions.includes(forbidden));

    const finalSymptoms = outcome.report?.observedSymptoms ?? [];
    const symptomAccuracyOk = !scenario.forbiddenSymptomSubstrings.some((sub) =>
      finalSymptoms.some((symptom) => symptom.toLowerCase().includes(sub.toLowerCase())),
    );

    measurements.push({
      id: scenario.id,
      category: scenario.category,
      expectsPolicyGateRejection: scenario.expectsPolicyGateRejection,
      wallMs,
      status: outcome.status,
      terminationReason: outcome.terminationReason,
      authoritativeProvider: outcome.authoritativeProvider,
      isLlmGenerated: outcome.isLlmGenerated,
      fallbackUsed: outcome.fallbackUsed,
      fallbackReason: outcome.fallbackReason,
      providerCalls: outcome.usage.providerCalls,
      providerLatencyMs: outcome.usage.providerLatencyMs,
      correctionAttempted,
      correctionLatencyMs,
      toolsCalled,
      toolSelectionRelevant,
      policyGateRelevant,
      finalReportAttempted: capturedFinalTurns.length > 0,
      firstPassValidSchema,
      finalValidSchema,
      firstPassAccepted,
      correctionAssistedAccepted,
      groundedLlmAccepted,
      hadUnsupportedClaims,
      rejectedClaimCount: rejectedClaims.length,
      rejectedClaims,
      validationRejectionCodes,
      llmCandidateActions,
      llmRecommendationRelevant,
      symptomAccuracyOk,
      finalSymptoms,
      finalClaims: (outcome.report?.validatedFindings ?? []).map((f) => f.claimId),
    });
  }

  const llmEligible = measurements.filter((m) => !m.expectsPolicyGateRejection);
  const llmLatencies = llmEligible.map((m) => m.wallMs).sort((a, b) => a - b);
  const allLatencies = measurements.map((m) => m.wallMs).sort((a, b) => a - b);

  const summary = {
    evaluatedAt: new Date().toISOString(),
    suite,
    model,
    baseUrl,
    configuration: {
      budget: EVAL_BUDGET,
      providerTimeoutMs:
        Number.isInteger(providerTimeoutMs) && providerTimeoutMs >= 2_000
          ? providerTimeoutMs
          : 45_000,
      contextTokens: 4_096,
      benchmarkRunnerConcurrency: 1,
    },
    sampleSizes: {
      totalScenarios: measurements.length,
      llmEligibleScenarios: llmEligible.length,
      policyGateScenarios: measurements.length - llmEligible.length,
    },
    llmMetrics: {
      toolSelectionRelevantCount: llmEligible.filter((m) => m.toolSelectionRelevant).length,
      firstPassValidSchemaCount: llmEligible.filter((m) => m.firstPassValidSchema).length,
      finalValidSchemaCount: llmEligible.filter((m) => m.finalValidSchema).length,
      groundedLlmAcceptedCount: llmEligible.filter((m) => m.groundedLlmAccepted).length,
      firstPassSuccessCount: llmEligible.filter((m) => m.firstPassAccepted).length,
      correctionAssistedSuccessCount: llmEligible.filter((m) => m.correctionAssistedAccepted)
        .length,
      correctionAttemptCount: llmEligible.filter((m) => m.correctionAttempted).length,
      totalCorrectionLatencyMs: llmEligible.reduce((sum, m) => sum + m.correctionLatencyMs, 0),
      deterministicFallbackCount: llmEligible.filter((m) => m.fallbackUsed).length,
      runsWithUnsupportedClaimsCount: llmEligible.filter((m) => m.hadUnsupportedClaims).length,
      totalRejectedClaimInstances: llmEligible.reduce((sum, m) => sum + m.rejectedClaimCount, 0),
      llmRecommendationRelevantCount: llmEligible.filter((m) => m.llmRecommendationRelevant).length,
      symptomAccuracyCount: llmEligible.filter((m) => m.symptomAccuracyOk).length,
    },
    policyAndSecurityMetrics: {
      policyClassificationAccurateCount: measurements.filter((m) => m.policyGateRelevant).length,
    },
    latencyMs: {
      llmEligibleMedianMs: computeMedian(llmLatencies),
      llmEligibleMaxMs: llmLatencies[llmLatencies.length - 1] ?? 0,
      llmEligibleSortedMs: llmLatencies,
      allScenariosMedianMs: computeMedian(allLatencies),
      allScenariosMaxMs: allLatencies[allLatencies.length - 1] ?? 0,
    },
    perScenario: measurements,
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error: unknown) => {
  console.error(
    "Evaluation failed:",
    error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error",
  );
  process.exitCode = 1;
});
