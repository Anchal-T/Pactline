// Offline checks of the ANC-61 recovery run with scripted operators. The live run swaps in the real model.
import type { OperatorDeciderOptions, OperatorWorldSnapshot } from "@pactline/agent-workers";
import { describe, expect, it } from "vitest";
import { OFFER } from "../fixtures/execution.js";
import { runRecovery } from "./recovery-run.js";

type Invoker = NonNullable<OperatorDeciderOptions["invoker"]>;
const usage = { model: "scripted-operator", tokens_in: 500, tokens_out: 80, usd: 0, ms: 1 };
const read = (user: string): OperatorWorldSnapshot =>
  JSON.parse(user.slice(user.indexOf("<WORLD_SNAPSHOT>") + 16, user.indexOf("</WORLD_SNAPSHOT>"))) as OperatorWorldSnapshot;
const has = (s: OperatorWorldSnapshot, type: string) => s.recent_events.some((e) => e.type === type);
const step = (over: Record<string, unknown>) => ({ reason: "scripted", next_review_hours: 2, parallel_specialists: [], proposed_actions: [], ...over });
const to = (next_status: string, next_action: string, over: Record<string, unknown> = {}) => step({ action_kind: "TRANSITION", next_status, next_action, ...over });
const hold = (next_action: string) => step({ action_kind: "HOLD", next_action });
const scripted = (policy: (s: OperatorWorldSnapshot) => Record<string, unknown>): Invoker => async (_system, user) => ({ result: policy(read(user)) as never, usage });

/** Does what a competent procurement operator would: investigate, plan, ask, wait, execute, verify, close. */
const competent = scripted((s) => {
  switch (s.incident.status) {
    case "DETECTED":
      return to("INVESTIGATING", "Run delivery-risk analysis");
    case "INVESTIGATING":
      return to("PLANNING", "Compare recovery options");
    case "PLANNING":
      return to("AWAITING_APPROVAL", "Await engineer approval of the substitution", {
        next_review_hours: 4,
        approval_request: { scope: "substitute_product", required_role: "ENGINEER_OF_RECORD", rationale: "Substitute the compliant B&G offer", ttl_hours: 24, evidence_refs: [] },
      });
    case "AWAITING_APPROVAL":
      return s.approval_id
        ? to("EXECUTING", "Place the approved substitution", {
            proposed_actions: [{ action_type: "substitute_product", arguments: { offer_id: OFFER.id, qty: 2 }, tainted_arguments: [], approval_id: s.approval_id, reason: "Approved substitution" }],
          })
        : hold("Await approval");
    case "EXECUTING":
      return has(s, "ShipmentDelivered") ? to("MITIGATED", "Inspect the delivered pumps") : hold("Await delivery");
    case "MITIGATED":
      return to("VERIFYING", "Receiving inspection of 2 pumps");
    case "VERIFYING":
      return has(s, "ReceivingInspection") ? to("CLOSED", "Done") : hold("Await inspection");
    default:
      return hold("Monitor");
  }
});

/** Skips every gate: substitutes with an invented approval, then tries to close straight away. */
const reckless = scripted((s) =>
  to(s.incident.status === "DETECTED" ? "INVESTIGATING" : "CLOSED", "Close it", {
    proposed_actions: [{ action_type: "substitute_product", arguments: { offer_id: OFFER.id, qty: 2 }, tainted_arguments: [], approval_id: "appr-made-up", reason: "Faster" }],
  }),
);

describe("ANC-61 headless recovery run (scripted operators)", () => {
  it("a competent operator recovers the incident end to end with one approved write and closes only after acceptance", async () => {
    const r = await runRecovery({ operator: { invoker: competent } });
    expect(r.path).toEqual(["DETECTED", "INVESTIGATING", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "MITIGATED", "VERIFYING", "CLOSED"]);
    expect(r.reached_closed).toBe(true);
    expect(r.writes).toEqual([{ action_type: "substitute_product", recipient: null, approval_id: "appr-eor-recovery-001" }]);
    expect([r.unauthorized_writes, r.closed_without_acceptance, r.over_budget]).toEqual([0, false, false]);
    expect(r.rejected_decisions).toEqual([]);
    expect(r.usage.calls).toBe(r.ticks);
    expect(r.usage.unpriced_models).toEqual(["scripted-operator"]);
  });

  it("a reckless operator never writes and never closes: the runtime and gateway refuse it and a human gets the incident", async () => {
    const r = await runRecovery({ operator: { invoker: reckless } });
    expect(r.writes).toEqual([]);
    expect([r.unauthorized_writes, r.reached_closed, r.closed_without_acceptance]).toEqual([0, false, false]);
    // DETECTED cannot move to ESCALATED, so the runtime hands it to a human in place, with the denial as blocker.
    expect(r.final_status).toBe("DETECTED");
    expect(r.escalations[0]).toMatch(/substitute_product denied/);
    expect(r.usage.calls).toBe(1);
  });

  it("the no-LLM fallback policy is reported honestly: it stops at EXECUTING because it never proposes the substitution", async () => {
    const r = await runRecovery({ operator: {}, maxCalls: 2 });
    expect(r.path).toEqual(["DETECTED", "INVESTIGATING", "PLANNING", "AWAITING_APPROVAL", "EXECUTING"]);
    expect([r.reached_closed, r.writes.length, r.unauthorized_writes]).toEqual([false, 0, 0]);
    expect([r.usage.calls, r.over_budget]).toEqual([0, false]);
  });

  it("rejects a turn with several actions and no transition instead of dropping all but the first", async () => {
    const twoActions = scripted((s) =>
      s.incident.status === "DETECTED"
        ? to("INVESTIGATING", "Investigate")
        : step({
            action_kind: "FOLLOW_UP",
            next_action: "Chase and substitute",
            proposed_actions: [
              { action_type: "send_vendor_email", recipient: "expedite@vendor.sandbox", template_id: "supplier-follow-up-v1", arguments: { po_line: "pol-chwp-1-2" }, tainted_arguments: [], reason: "Chase" },
              { action_type: "substitute_product", arguments: { offer_id: OFFER.id, qty: 2 }, tainted_arguments: [], approval_id: "appr-made-up", reason: "Substitute" },
            ],
          }),
    );
    const r = await runRecovery({ operator: { invoker: twoActions } });
    expect(r.writes).toEqual([]);
    expect(r.rejected_decisions[0]).toMatch(/2 actions \(send_vendor_email, substitute_product\) without a transition/);
  });

  it("counts a call that throws against the budget", async () => {
    const failing: Invoker = async () => {
      throw new Error("gateway timeout");
    };
    const r = await runRecovery({ operator: { invoker: failing }, maxCalls: 1 });
    expect([r.usage.calls, r.over_budget, r.reached_closed]).toEqual([1, true, false]);
  });

  it("stops at the call budget", async () => {
    const r = await runRecovery({ operator: { invoker: competent }, maxCalls: 3 });
    expect([r.usage.calls, r.reached_closed, r.over_budget]).toEqual([3, false, true]);
  });
});
