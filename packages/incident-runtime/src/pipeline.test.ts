import { describe, expect, it } from "vitest";
import type { IncidentId, TaskId } from "@pactline/domain";
import { MemoryIncidentQueue, MemoryTaskQueue } from "./memory-stores.js";
import { liveSpecialists } from "./live-specialists.js";
import { specialistRunner, turnToDecision, type IncidentView } from "./pipeline.js";
import { pinConflict, type IncidentRecord, type TaskRecord } from "./ports.js";

const INC = "inc-1" as IncidentId;
const NOW = new Date("2026-12-14T09:00:00Z");
const incident: IncidentRecord = {
  id: INC,
  status: "DETECTED",
  owner: "operator-decider",
  next_action: "Triage",
  blocker: null,
  next_review_at: NOW,
  accepted_qty: 0,
  required_qty: 2,
  has_valid_waiver: false,
  has_schedule_disposition: false,
  has_valid_approval: false,
  approval_expired: false,
  follow_ups: 0,
  failures: 0,
};
const task = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: "t-1" as TaskId,
  incident_id: INC,
  specialist: "S1_DELIVERY_RISK",
  input: { po_line_id: "pol-1", schedule_rev: "sched-1" },
  pin: { schedule_rev: "sched-1" },
  status: "QUEUED",
  attempts: 0,
  available_at: NOW,
  result: null,
  error: null,
  ...over,
});
const view: IncidentView = {
  severity: "CRITICAL",
  project_id: "proj-1",
  package_id: "pkg-1",
  po_line_id: "pol-1",
  subject_id: "pol-1",
  pins: { schedule_rev: "sched-1" },
  recent_events: [],
};

describe("pinConflict", () => {
  it("compares only revisions both name", () => {
    expect(pinConflict({ schedule_rev: "s1", commitment_count: 3 }, { schedule_rev: "s1", config_rev: "c1" })).toBeNull();
    expect(pinConflict({ schedule_rev: "s0" }, { schedule_rev: "s1" })).toBe("read schedule_rev=s0, pinned s1");
  });
});

describe("task dispatch through the incident commit", () => {
  it("queues the tasks with the commit and drops them when the lease is lost", async () => {
    const tasks = new MemoryTaskQueue();
    const incidents = new MemoryIncidentQueue(undefined, tasks);
    incidents.put(incident);
    const [lease] = await incidents.claimDue("w1", NOW, 60_000, 1);
    incidents.put({ ...incident, next_action: "Edited by a human" });
    expect(await incidents.commit(lease!, NOW, incident, [], [task()])).toBe("LEASE_LOST");
    expect(await tasks.forIncident(INC)).toEqual([]);

    const after = new Date(NOW.getTime() + 61_000);
    const [fresh] = await incidents.claimDue("w1", after, 60_000, 1);
    expect(await incidents.commit(fresh!, after, incident, [], [task(), task()])).toBe("COMMITTED");
    expect((await tasks.forIncident(INC)).map((t) => t.id)).toEqual(["t-1"]);
  });

  it("opens an incident once and wakes it afterwards", async () => {
    const incidents = new MemoryIncidentQueue();
    expect(await incidents.openOrWake({ ...incident, next_review_at: NOW }, NOW, "evt-1")).toBe("OPENED");
    const later = new Date(NOW.getTime() + 1000);
    expect(await incidents.openOrWake({ ...incident, status: "DETECTED" }, later, "evt-2")).toBe("WOKEN");
    expect(incidents.get(INC)?.next_review_at).toEqual(later);
  });
});

describe("specialist registry", () => {
  it("fails a task for an unregistered specialist so the runtime's retry budget ends it", async () => {
    await expect(specialistRunner({})(task())).rejects.toThrow("No specialist registered for S1_DELIVERY_RISK");
  });

  it("registers only the specialists whose dependencies are supplied", async () => {
    const registry = liveSpecialists({ now: () => NOW, deliveryRisk: { snapshot: async () => null } });
    expect(Object.keys(registry)).toEqual(["S1_DELIVERY_RISK"]);
    expect(registry.S1_DELIVERY_RISK!.prepare(view, incident)).toEqual({ po_line_id: "pol-1", schedule_rev: "sched-1" });
    expect(registry.S1_DELIVERY_RISK!.prepare({ ...view, pins: {} }, incident)).toBeNull();
    // The real S1 without a world snapshot abstains instead of inventing a forecast.
    const result = await specialistRunner(registry)(task());
    expect([result.status, result.input_versions]).toEqual(["ABSTAINED", { schedule_rev: "sched-1" }]);
  });
});

describe("turnToDecision", () => {
  const decision = (over: Record<string, unknown>) => ({ action_kind: "HOLD", reason: "r", next_review_hours: 2, parallel_specialists: [], proposed_actions: [], ...over }) as never;
  const action = { action_type: "send_vendor_email", recipient: "v@x", arguments: {}, tainted_arguments: [], reason: "chase", action_id: "llm-chosen-id" };

  it("strips the model's action id and binds actions to the incident subject", () => {
    const d = turnToDecision({ decision: decision({ action_kind: "FOLLOW_UP", proposed_actions: [action] }) }, { now: NOW, actor: "op", subject_id: "pol-1" });
    expect(d).toMatchObject({ kind: "FOLLOW_UP", action: { action_type: "send_vendor_email", actor: "op", subject_id: "pol-1" } });
    expect(d.kind === "FOLLOW_UP" && "action_id" in d.action).toBe(false);
  });

  it("rejects a follow-up that also dispatches tasks rather than dropping either", () => {
    const tasks = [{ specialist: "S2_INVESTIGATION" as const, input: {}, pin: {} }];
    expect(() => turnToDecision({ decision: decision({ proposed_actions: [action] }) }, { now: NOW, actor: "op", subject_id: "pol-1", tasks })).toThrow(/without a transition/);
  });
});
