import { describe, expect, it } from "vitest";
import { assertIsolatedIntegrationTargets } from "./integration-safety.js";

describe("integration target safety", () => {
  it("accepts only explicitly isolated database targets", () => {
    expect(() =>
      assertIsolatedIntegrationTargets(
        "postgresql://localhost/flowledger_test",
        "redis://localhost:6379/1",
      ),
    ).not.toThrow();
    expect(() =>
      assertIsolatedIntegrationTargets(
        "postgresql://localhost/flowledger",
        "redis://localhost:6379/1",
      ),
    ).toThrow("must end in _test");
    expect(() =>
      assertIsolatedIntegrationTargets(
        "postgresql://localhost/flowledger_test",
        "redis://localhost:6379/0",
      ),
    ).toThrow("non-default Redis DB");
  });
});
