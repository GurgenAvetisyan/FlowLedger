import { describe, expect, it } from "vitest";
import { PermanentJobError } from "./errors.js";
import { JOB_NAMES } from "./constants.js";
import { parseJobPayload } from "./payloads.js";

describe("background job payloads", () => {
  it("accepts supported job payloads", () => {
    const checkoutSessionId = "11111111-1111-4111-8111-111111111111";
    expect(parseJobPayload(JOB_NAMES.paymentReconcile, { checkoutSessionId })).toEqual({
      name: JOB_NAMES.paymentReconcile,
      data: { checkoutSessionId },
    });
    expect(parseJobPayload(JOB_NAMES.paymentReconcileSweep, { batchSize: 10 })).toEqual({
      name: JOB_NAMES.paymentReconcileSweep,
      data: { batchSize: 10 },
    });
  });

  it("rejects unknown job types and invalid payloads", () => {
    expect(() => parseJobPayload("payment.unknown", {})).toThrow(/Unsupported job type/);
    expect(() =>
      parseJobPayload(JOB_NAMES.paymentReconcile, { checkoutSessionId: "not-a-uuid" }),
    ).toThrow();
  });

  it("marks permanent job errors as non-retryable", () => {
    const error = new PermanentJobError("bad payload");
    expect(error.name).toBe("PermanentJobError");
  });
});
