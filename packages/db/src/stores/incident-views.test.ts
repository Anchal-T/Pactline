import { describe, expect, it } from "vitest";
import { diffPlanSteps, s1Assessment, uiConfidenceFromTier, type PlanStepLike } from "./incident-views.js";

function s1Envelope(overrides: { result?: unknown; tier?: string } = {}) {
  return {
    specialist: "delivery_risk",
    version: "1.0.0",
    run_id: "run_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    case_id: "po-line-1",
    idempotency_key: `sha256:${"a".repeat(64)}`,
    status: "OK",
    result: overrides.result ?? { p_on_time: 0.82 },
    findings: [],
    confidence: {
      score: 0.8,
      method: "evidence_coverage",
      tier: overrides.tier ?? "PROBABLE",
      evidence_coverage: 1,
      reason: "All required CPM inputs have primary evidence.",
    },
    evidence: [],
    handoff: null,
    next_suggested: [],
    assumptions: [],
    input_versions: { requirement_rev: "req-1" },
    generated_at: "2026-12-01T00:00:00.000Z",
    model_usage: [],
    assertions: [],
  };
}

describe("s1Assessment", () => {
  it("reads P(on-time) and the mapped confidence tier from a valid S1 envelope", () => {
    expect(s1Assessment(s1Envelope())).toEqual({
      p_on_time: 0.82,
      confidence: "MEDIUM",
      confidence_reason: "All required CPM inputs have primary evidence.",
    });
  });

  it("returns null probability when the result carries none, never a made-up value", () => {
    expect(s1Assessment(s1Envelope({ result: { p_on_time: null } }))?.p_on_time).toBeNull();
    expect(s1Assessment(s1Envelope({ result: { p_on_time: 1.5 } }))?.p_on_time).toBeNull();
  });

  it("returns null for anything that does not validate as an envelope", () => {
    expect(s1Assessment(null)).toBeNull();
    expect(s1Assessment({ result: { p_on_time: 0.5 } })).toBeNull();
  });
});

describe("uiConfidenceFromTier", () => {
  it("maps each domain tier onto the dashboard scale", () => {
    expect(uiConfidenceFromTier("CERTAIN")).toBe("HIGH");
    expect(uiConfidenceFromTier("PROBABLE")).toBe("MEDIUM");
    expect(uiConfidenceFromTier("POSSIBLE")).toBe("LOW");
    expect(uiConfidenceFromTier("INSUFFICIENT_EVIDENCE")).toBe("ABSTAINED");
  });
});

describe("diffPlanSteps", () => {
  const step = (id: string, description: string, status = "PENDING", assigned_to: string | null = null): PlanStepLike =>
    ({ step_id: id, description, status, assigned_to });

  it("reports added, removed and changed steps by step_id", () => {
    const previous = [step("a", "Expedite pump"), step("b", "Notify vendor"), step("c", "Arrange crane")];
    const current = [step("a", "Expedite pump", "IN_PROGRESS"), step("c", "Arrange crane"), step("d", "Alternate source")];
    expect(diffPlanSteps(previous, current)).toEqual({
      added: ["Alternate source"],
      removed: ["Notify vendor"],
      changed: ["Expedite pump"],
    });
  });

  it("returns empty lists for identical revisions", () => {
    const steps = [step("a", "Expedite pump")];
    expect(diffPlanSteps(steps, steps)).toEqual({ added: [], removed: [], changed: [] });
  });
});
