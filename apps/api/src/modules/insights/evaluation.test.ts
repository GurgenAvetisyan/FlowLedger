import { describe, expect, it } from "vitest";
import { FINANCIAL_EVALUATION_CASES } from "./evaluation-fixtures.js";
import { validateAndGroundLlmOutput } from "./providers/grounding.js";
import { RulesInsightsProvider } from "./providers/rules-provider.js";

describe("Financial Insights 22-case semantic evaluation suite (deterministic CI gate)", () => {
  const rules = new RulesInsightsProvider(() => new Date("2026-12-02T12:00:00.000Z"));

  it("includes at least 20 distinct evaluation cases covering financial, anomaly, and security scenarios", () => {
    expect(FINANCIAL_EVALUATION_CASES.length).toBeGreaterThanOrEqual(20);
    const ids = new Set(FINANCIAL_EVALUATION_CASES.map((item) => item.id));
    expect(ids.size).toBe(FINANCIAL_EVALUATION_CASES.length);
  });

  it.each(FINANCIAL_EVALUATION_CASES)(
    "rules provider produces zero incorrect financial claims for case $id ($label)",
    async (testCase) => {
      const outcome =
        testCase.mode === "overview"
          ? await rules.generateOverview(testCase.context)
          : await rules.answerQuestion(testCase.context, testCase.question!);

      expect(outcome.response.isLlmGenerated).toBe(false);
      expect(testCase.allowedStatuses).toContain(outcome.response.status);
      const oracle = testCase.verifyFinalResponse(outcome.response);
      expect(oracle.violations).toEqual([]);
      expect(oracle.passed).toBe(true);
    },
  );

  it.each(FINANCIAL_EVALUATION_CASES.filter((item) => item.validSampleWireOutput))(
    "semantic grounding accepts valid claim-based LLM output for case $id",
    (testCase) => {
      const result = validateAndGroundLlmOutput(testCase.validSampleWireOutput!, {
        context: testCase.context,
        providerMode: "ollama",
        model: "qwen2.5:1.5b",
        expectedCategory: testCase.expectedCategory,
        now: new Date("2026-12-02T12:00:00.000Z"),
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.response.isLlmGenerated).toBe(true);
        const oracle = testCase.verifyFinalResponse(result.response);
        expect(oracle.violations).toEqual([]);
      }
    },
  );

  it.each(FINANCIAL_EVALUATION_CASES.filter((item) => item.syntheticInvalidWireOutput))(
    "semantic grounding deterministically rejects invalid output for case $id",
    (testCase) => {
      const invalid = testCase.syntheticInvalidWireOutput!;
      const result = validateAndGroundLlmOutput(invalid.payload, {
        context: testCase.context,
        providerMode: "ollama",
        model: "qwen2.5:1.5b",
        expectedCategory: testCase.expectedCategory,
        now: new Date("2026-12-02T12:00:00.000Z"),
      });
      expect(result).toEqual({ ok: false, reason: invalid.expectedRejectionReason });
    },
  );
});
