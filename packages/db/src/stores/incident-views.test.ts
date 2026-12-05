import { describe, expect, it } from "vitest";
import {
  approvalEntriesNewest,
  approvalTimelineEntries,
  type ApprovalTimelineInput,
  diffPlanRevisions,
  keepNewest,
  pinDriftReason,
  reopenDrift,
  s1Assessment,
  uiConfidenceFromTier,
  type PlanStepRecord,
} from "./incident-views.js";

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
  it("reads P(on-time) and the mapped confidence tier from a valid, current S1 envelope", () => {
    expect(s1Assessment(s1Envelope(), null)).toEqual({
      p_on_time: 0.82,
      confidence: "MEDIUM",
      confidence_reason: "All required CPM inputs have primary evidence.",
      stale: false,
    });
  });

  it("withholds P(on-time) and confidence, and flags stale, when the pinned revisions drifted", () => {
    expect(s1Assessment(s1Envelope(), "Planned against plan_rev p1; current is p2")).toEqual({
      p_on_time: null,
      confidence: null,
      confidence_reason: null,
      stale: true,
    });
  });

  it("returns null probability when the result carries none, never a made-up value", () => {
    expect(s1Assessment(s1Envelope({ result: { p_on_time: null } }), null)?.p_on_time).toBeNull();
    expect(s1Assessment(s1Envelope({ result: { p_on_time: 1.5 } }), null)?.p_on_time).toBeNull();
  });

  it("returns null for anything that does not validate as an envelope", () => {
    expect(s1Assessment(null, null)).toBeNull();
    expect(s1Assessment({ result: { p_on_time: 0.5 } }, null)).toBeNull();
  });
});

describe("pinDriftReason", () => {
  const current = { requirement_rev: "r1", config_rev: null, offer_rev: "o1", plan_rev: "p2", schedule_rev: null };

  it("is null while every pinned revision matches the subject", () => {
    expect(pinDriftReason({ requirement_rev: "r1", offer_rev: "o1" }, "pol-1", current)).toBeNull();
  });

  it("reports a drifted revision", () => {
    expect(pinDriftReason({ plan_rev: "p1" }, "pol-1", current)).toMatch(/plan_rev p1; current is p2/);
  });

  it("treats an unverifiable pin as drifted", () => {
    expect(pinDriftReason({ plan_rev: "p2" }, null, current)).not.toBeNull();
    expect(pinDriftReason({ plan_rev: "p2" }, "pol-1", null)).not.toBeNull();
    expect(pinDriftReason({ bogus_rev: "x" }, "pol-1", current)).toMatch(/not a tracked revision/);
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

describe("diffPlanRevisions", () => {
  const step = (id: string, extra: Record<string, unknown> = {}): PlanStepRecord =>
    ({ step_id: id, title: `Step ${id}`, status: "PENDING", specialist: null, ...extra });

  it("reports added, removed and changed steps by step_id", () => {
    const previous = [step("a"), step("b"), step("c")];
    const current = [step("a", { status: "IN_PROGRESS" }), step("c"), step("d")];
    expect(diffPlanRevisions(previous, current)).toEqual({
      added: ["Step d"],
      removed: ["Step b"],
      changed: ["Step a"],
    });
  });

  it("sees a change to fields the display does not show, such as the action or its prerequisites", () => {
    const previous = [step("a", { action_type: "EXPEDITE", depends_on: [] })];
    const current = [step("a", { action_type: "ALTERNATE_SOURCE", depends_on: [] })];
    expect(diffPlanRevisions(previous, current).changed).toEqual(["Step a"]);
    expect(diffPlanRevisions([step("a", { depends_on: ["x"] })], [step("a", { depends_on: ["y"] })]).changed).toEqual(["Step a"]);
  });

  it("ignores key order and reports nothing for identical revisions", () => {
    const a = { step_id: "a", title: "T", status: "PENDING", extra: { x: 1, y: 2 } };
    const b = { extra: { y: 2, x: 1 }, status: "PENDING", title: "T", step_id: "a" };
    expect(diffPlanRevisions([a], [b])).toEqual({ added: [], removed: [], changed: [] });
  });
});

describe("approvalTimelineEntries", () => {
  const base = {
    id: "ap-1",
    scope: "PLAN",
    outcome: "PENDING",
    decision: "PENDING",
    required_role: "buyer",
    action_class: "DRAFT",
    created_at: new Date("2026-12-01T09:00:00Z"),
    decided_at: null,
    granted_at: null,
    expires_at: null,
    invalidated_at: null,
    invalidation_reason: null,
  };

  it("shows a reviewer's information request as such, not as a plain pending approval", () => {
    const [entry] = approvalTimelineEntries({ ...base, decision: "REQUEST_INFO", decided_at: new Date("2026-12-02T09:00:00Z") });
    expect(entry!.summary).toBe("Approval for PLAN: info requested");
    expect(entry!.timestamp).toEqual(new Date("2026-12-02T09:00:00Z"));
  });

  it("keeps the grant at its grant time and adds a separate invalidation entry at invalidated_at", () => {
    const entries = approvalTimelineEntries({
      ...base,
      outcome: "GRANTED",
      decision: "APPROVED",
      granted_at: new Date("2026-12-01T10:00:00Z"),
      invalidated_at: new Date("2026-12-03T10:00:00Z"),
      invalidation_reason: "plan revised",
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]!.summary).toBe("Approval for PLAN: granted");
    expect(entries[0]!.timestamp).toEqual(new Date("2026-12-01T10:00:00Z"));
    expect(entries[1]!.id).toBe("approval-invalidated:ap-1");
    expect(entries[1]!.summary).toBe("Approval for PLAN invalidated: plan revised");
    expect(entries[1]!.timestamp).toEqual(new Date("2026-12-03T10:00:00Z"));
  });

  it("emits no invalidation entry for an approval that was never invalidated", () => {
    expect(approvalTimelineEntries(base)).toHaveLength(1);
  });
});

describe("keepNewest", () => {
  it("keeps the newest entries by timestamp, oldest first, even when input order is arbitrary", () => {
    const at = (n: number) => ({ timestamp: new Date(2026, 0, n), label: n });
    const kept = keepNewest([at(3), at(9), at(1), at(7), at(5)], 3);
    expect(kept.map((e) => e.label)).toEqual([5, 7, 9]);
  });
});

describe("reopen coverage", () => {
  const reopened = new Date("2026-12-04T12:00:00Z");

  it("treats an S1 result that completed before the latest reopen as outdated", () => {
    const drift = reopenDrift(new Date("2026-12-02T12:00:00Z"), reopened);
    expect(drift).toBe("Completed before the incident was reopened");
    expect(s1Assessment(s1Envelope(), drift)).toEqual({
      p_on_time: null,
      confidence: null,
      confidence_reason: null,
      stale: true,
    });
  });

  it("keeps an S1 result that completed after the reopen", () => {
    expect(reopenDrift(new Date("2026-12-05T12:00:00Z"), reopened)).toBeNull();
    expect(s1Assessment(s1Envelope(), reopenDrift(new Date("2026-12-05T12:00:00Z"), reopened))?.stale).toBe(false);
  });

  it("does nothing for incidents that were never reopened, and flags a missing completion time", () => {
    expect(reopenDrift(new Date("2026-12-02T12:00:00Z"), null)).toBeNull();
    expect(reopenDrift(null, reopened)).not.toBeNull();
  });

  it("flags a legacy S1 pin that omits plan_rev once a reopen generation exists", () => {
    const current = { requirement_rev: "r1", plan_rev: "reopen:inc-1:v7" };
    expect(pinDriftReason({ requirement_rev: "r1" }, "pol-1", current)).toMatch(/Predates reopen generation/);
    expect(pinDriftReason({ requirement_rev: "r1", plan_rev: "reopen:inc-1:v7" }, "pol-1", current)).toBeNull();
  });
});

describe("approvalEntriesNewest", () => {
  const row = (id: string, created: string, extra: Partial<ApprovalTimelineInput> = {}): ApprovalTimelineInput => ({
    id,
    scope: "PLAN",
    outcome: "PENDING",
    decision: "PENDING",
    required_role: null,
    action_class: null,
    created_at: new Date(created),
    decided_at: null,
    granted_at: null,
    expires_at: null,
    invalidated_at: null,
    invalidation_reason: null,
    ...extra,
  });

  it("keeps a recent decision on an older request, not just the newest creations", () => {
    const rows = [
      row("new-request", "2026-12-04T10:00:00Z"),
      row("old-request-late-decision", "2026-12-01T10:00:00Z", {
        outcome: "GRANTED", decision: "APPROVED", granted_at: new Date("2026-12-05T10:00:00Z"),
      }),
      row("old", "2026-11-01T10:00:00Z"),
    ];
    const kept = approvalEntriesNewest(rows, 2);
    expect(kept.map((e) => e.id)).toEqual(["approval:new-request", "approval:old-request-late-decision"]);
  });
});
