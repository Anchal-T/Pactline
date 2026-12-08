// Regression tests for the ANC-52 review findings: durable triggers, commit-bound decision records, strict pin
// currency, PO-line-derived incident ids, and live S5/S6 inputs from recorded world facts.
import { describe, expect, it } from "vitest";
import { asId, type ActivityId, type IncidentId, type NormalizedEvent, type SourceRef, type TaskId } from "@pactline/domain";
import { loadLeadTimeData, type OperatorDeciderOptions, type RecoverySource } from "@pactline/agent-workers";
import { MemoryGatewayStore } from "@pactline/execution-gateway";
import { DEFAULT_SCHEDULER_POLICY, IncidentRuntime, MemoryEventStore, VirtualClock, type EventPropagationDeps, type EventStore } from "./incident-runtime.js";
import { MemoryAuditLog, MemoryIncidentQueue, MemoryReceiptReader, MemoryTaskQueue } from "./memory-stores.js";
import { liveSpecialists } from "./live-specialists.js";
import { approvalRequestRecordId, delayIncidentTrigger, operatorDecider, pinStillCurrent, specialistRunner, type DelayImpact, type IncidentView } from "./pipeline.js";
import type { Decider, DecisionRecord, IncidentRecord, Outbox, TaskRecord } from "./ports.js";

const T0 = "2026-12-14T09:05:00Z";
const IMPACT: DelayImpact = { po_line_id: "pol-1", severity: "CRITICAL", required_qty: 2 };

const delay = (over: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  event_id: "11111111-1111-5111-8111-111111111111",
  type: "VendorCommitmentChanged",
  project_id: "proj-1",
  subject_type: "POLine",
  subject_id: "pol-1",
  occurred_at: new Date("2026-12-14T09:00:00Z"),
  received_at: new Date(T0),
  source: "vendor-email",
  source_event_id: "forecast-1-v1",
  source_version: null,
  evidence_ref: null,
  correlation_id: null,
  payload: { revised_arrival_date: "2027-01-07" },
  tainted_fields: ["payload.revised_arrival_date"],
  ...over,
});

const detected = (id: string, over: Partial<IncidentRecord> = {}): IncidentRecord => ({
  id: id as IncidentId,
  status: "DETECTED",
  owner: "operator-decider",
  next_action: "Triage",
  blocker: null,
  next_review_at: new Date(T0),
  accepted_qty: 0,
  required_qty: 2,
  has_valid_waiver: false,
  has_schedule_disposition: false,
  has_valid_approval: false,
  approval_expired: false,
  follow_ups: 0,
  failures: 0,
  ...over,
});

const NO_OUTBOX: Outbox = {
  authorize: async () => ({ authorized: true }) as never,
  enqueue: async () => ({ authorized: true }) as never,
  tickOutbox: async () => undefined,
};

function harness(decide: Decider, assess: (e: NormalizedEvent) => Promise<DelayImpact | null>, events: EventStore & Partial<MemoryEventStore> = new MemoryEventStore(), propagation: EventPropagationDeps | null = null) {
  const clock = new VirtualClock(T0);
  const tasks = new MemoryTaskQueue();
  const incidents = new MemoryIncidentQueue(undefined, tasks);
  const audit = new MemoryAuditLog();
  const runtime = new IncidentRuntime(clock, events, {
    workerId: "w1",
    incidents,
    tasks,
    outbox: NO_OUTBOX,
    receipts: new MemoryReceiptReader(new MemoryGatewayStore()),
    audit,
    decide,
    runTask: async () => Promise.reject(new Error("no specialists")),
    onEvent: delayIncidentTrigger({ incidents, assess }),
  }, propagation);
  return { clock, tasks, incidents, audit, runtime, events };
}

const holdForever: Decider = async (_i, now) => ({ kind: "HOLD", next_review_at: new Date(now.getTime() + 3_600_000) });

describe("durable incident triggers", () => {
  it("retries a failed trigger on the duplicate redelivery instead of reporting the duplicate as done", async () => {
    let fail = true;
    const h = harness(holdForever, async () => {
      if (fail) throw new Error("schedule engine unavailable");
      return IMPACT;
    });
    expect(await h.runtime.ingestEvent(delay())).toMatchObject({ success: false, error: "Incident trigger failed: schedule engine unavailable" });
    expect(h.incidents.get("inc:pol-1" as IncidentId)).toBeUndefined();
    expect(h.audit.entries.map((e) => e.kind)).toEqual(["TRIGGER_FAILED"]);

    fail = false;
    expect(await h.runtime.ingestEvent(delay())).toEqual({ success: true, event_id: delay().event_id, duplicate: true });
    expect(h.incidents.get("inc:pol-1" as IncidentId)?.status).toBe("DETECTED");
    // Retried once and done: a third delivery runs nothing.
    fail = true;
    expect(await h.runtime.ingestEvent(delay())).toMatchObject({ success: true, duplicate: true });
  });

  it("propagates a newly stored event even when its trigger fails, only once, and leaves incident creation to the trigger", async () => {
    const writes: string[] = [];
    const created: string[] = [];
    const propagation = {
      clock: { now: () => new Date(T0) },
      // Enough world for propagation to reach a serious delay and, if it owned incidents, create one.
      worldState: {
        getPOLineForecast: async () => ({ po_line_id: "pol-1", material_need_id: "need-1", package_id: "pkg-1" }),
        getMaterialNeedContext: async () => ({ material_need_id: "need-1", activity_id: "act-1", required_qty: 2, required_usable_date: "2026-12-20", readiness_buffer_days: 2 }),
        getSchedule: async () => null,
        getActiveIncidentForNeed: async () => null,
      },
      worldStateWriter: {
        updatePOLineForecast: async (id: string, date: string) => { writes.push(`forecast ${id} ${date}`); },
        recordVendorCommitment: async (id: string, date: string) => { writes.push(`commitment ${id} ${date}`); },
      },
      incidents: { createIncident: async (i: { incident_id: string }) => { created.push(i.incident_id); }, updateIncidentSeverity: async () => true, reopenIncident: async () => undefined },
    } as unknown as EventPropagationDeps;
    let fail = true;
    const h = harness(holdForever, async () => {
      if (fail) throw new Error("schedule engine unavailable");
      return IMPACT;
    }, new MemoryEventStore(), propagation);
    expect(await h.runtime.ingestEvent(delay())).toMatchObject({ success: false });
    // The failed trigger did not skip the world writes.
    expect(writes).toEqual(["forecast pol-1 2027-01-07", "commitment pol-1 2027-01-07"]);
    fail = false;
    expect(await h.runtime.ingestEvent(delay())).toMatchObject({ success: true, duplicate: true });
    // The redelivery retried the trigger without propagating twice, and the delay opened exactly one incident.
    expect(writes).toHaveLength(2);
    expect(h.incidents.get("inc:pol-1" as IncidentId)?.status).toBe("DETECTED");
    expect(created).toEqual([]);
  });

  it("retries a failed trigger on the next tickIncidents when the event is never redelivered", async () => {
    let fail = true;
    const h = harness(holdForever, async () => {
      if (fail) throw new Error("timeout");
      return IMPACT;
    });
    await h.runtime.ingestEvent(delay());
    fail = false;
    await h.runtime.tickIncidents();
    // Backed off: not retried before its retry is due.
    expect(h.incidents.get("inc:pol-1" as IncidentId)).toBeUndefined();
    h.clock.advance(5 * 60_000);
    await h.runtime.tickIncidents();
    expect(h.incidents.get("inc:pol-1" as IncidentId)?.status).toBe("DETECTED");
    expect(await (h as unknown as { runtime: IncidentRuntime }).runtime.tickIncidents()).toBe(0);
  });

  it("defers failing triggers so they never hold back later events", async () => {
    const failing = new Set(Array.from({ length: 12 }, (_, i) => `pol-bad-${i}`));
    const events = new MemoryEventStore(() => h.clock.now());
    const h = harness(holdForever, async (e) => {
      if (failing.has(e.subject_id)) throw new Error("unresolvable PO line");
      return { ...IMPACT, po_line_id: e.subject_id };
    }, events);
    // More failing events than one batch (10), stored before a good one.
    for (const [i, bad] of [...failing].entries()) {
      await h.runtime.ingestEvent(delay({ event_id: `00000000-0000-5000-8000-0000000000${String(i).padStart(2, "0")}`, subject_id: bad, source_event_id: bad }));
    }
    const good = delay({ event_id: "22222222-2222-5222-8222-222222222222", subject_id: "pol-good", source_event_id: "good" });
    expect(await h.runtime.ingestEvent(good)).toMatchObject({ success: true });
    expect(h.incidents.get("inc:pol-good" as IncidentId)?.status).toBe("DETECTED");

    // A later event that arrives while the failures are backing off is triggered on the next tick too.
    const other = delay({ event_id: "33333333-3333-5333-8333-333333333333", subject_id: "pol-other", source_event_id: "other" });
    await events.storeIfNew(other, { dedupeKey: "other", seriesKey: null });
    await h.runtime.tickIncidents();
    expect(h.incidents.get("inc:pol-other" as IncidentId)?.status).toBe("DETECTED");
    // The failures were retried with backoff, not dropped.
    expect((await events.pendingTrigger(delay({ event_id: "00000000-0000-5000-8000-000000000000" }).event_id))?.attempts).toBe(1);
  });

  it("does not open a new generation when an already-handled event is replayed after the incident closed", async () => {
    const h = harness(holdForever, async () => IMPACT);
    await h.runtime.ingestEvent(delay());
    const opened = h.incidents.get("inc:pol-1" as IncidentId)!;
    h.incidents.put({ ...opened, status: "CLOSED", accepted_qty: 2, next_review_at: null, owner: null, next_action: null });
    // The pending mark failed to clear (or a second worker read it earlier): the same event runs again.
    await delayIncidentTrigger({ incidents: h.incidents, assess: async () => IMPACT })(delay(), new Date(T0));
    expect(h.incidents.get("inc:pol-1:2" as IncidentId)).toBeUndefined();
    // A new delay still opens the next generation.
    await h.runtime.ingestEvent(delay({ event_id: "44444444-4444-5444-8444-444444444444", source_event_id: "forecast-1-v2" }));
    expect(h.incidents.get("inc:pol-1:2" as IncidentId)?.status).toBe("DETECTED");
  });

  it("refuses an onEvent trigger over an event store that cannot keep trigger work pending", () => {
    const plain: EventStore = { storeIfNew: async () => "stored" };
    expect(() => harness(holdForever, async () => IMPACT, plain)).toThrow(/TriggerLog/);
  });
});

describe("delayIncidentTrigger incident ids", () => {
  it("keys the incident on the resolved PO line, not the vendor-supplied correlation id", async () => {
    const h = harness(holdForever, async () => IMPACT);
    h.incidents.put(detected("inc-victim", { next_review_at: new Date("2027-01-01T00:00:00Z") }));
    await h.runtime.ingestEvent(delay({ correlation_id: "inc-victim" }));
    expect(h.incidents.get("inc:pol-1" as IncidentId)?.status).toBe("DETECTED");
    expect(h.incidents.get("inc-victim" as IncidentId)?.next_review_at).toEqual(new Date("2027-01-01T00:00:00Z"));
  });

  it("opens the next generation once the line's incident is closed", async () => {
    const h = harness(holdForever, async () => IMPACT);
    h.incidents.put(detected("inc:pol-1", { status: "CLOSED", accepted_qty: 2, next_review_at: null, owner: null, next_action: null }));
    await h.runtime.ingestEvent(delay());
    expect(h.incidents.get("inc:pol-1:2" as IncidentId)?.status).toBe("DETECTED");
  });
});

describe("operator records commit with the review", () => {
  type Invoker = NonNullable<OperatorDeciderOptions["invoker"]>;
  const usage = { model: "scripted", tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 };
  const view: IncidentView = { severity: "CRITICAL", project_id: "proj-1", package_id: "pkg-1", po_line_id: "pol-1", subject_id: "pol-1", pins: { plan_rev: "plan-r1" }, recent_events: [] };

  it("leaves no plan or approval request behind when the review's commit is refused, and keeps them when it commits", async () => {
    let interfere: (() => void) | null = null;
    const plan: Invoker = async () => {
      interfere?.();
      return {
        result: {
          action_kind: "TRANSITION",
          next_status: "INVESTIGATING",
          reason: "plan",
          next_action: "Investigate",
          next_review_hours: 2,
          parallel_specialists: [],
          proposed_actions: [],
          replan_reason: "Initial plan",
          replan_steps: [{ step_id: "s1", seq: 1, kind: "SPECIALIST_CALL", title: "S1", depends_on: [], status: "PENDING", rationale: "risk", evidence_refs: [] }],
          approval_request: { scope: "substitute_product", required_role: "ENGINEER_OF_RECORD", rationale: "r", ttl_hours: 24, evidence_refs: [] },
        } as never,
        usage,
      };
    };
    const clock = new VirtualClock(T0);
    const tasks = new MemoryTaskQueue();
    const revisions = new MemoryGatewayStore(() => clock.now());
    await revisions.setRevisions("pol-1", { ...view.pins });
    const incidents = new MemoryIncidentQueue(undefined, tasks, revisions);
    incidents.put(detected("inc-1"));
    const decide = operatorDecider({
      operator: { invoker: plan },
      clock,
      world: { view: async () => view },
      registry: {},
      tasks,
      receipts: new MemoryReceiptReader(new MemoryGatewayStore()),
      incidents,
    });
    const runtime = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "w1", incidents, tasks, outbox: NO_OUTBOX, receipts: new MemoryReceiptReader(new MemoryGatewayStore()), audit: new MemoryAuditLog(), decide, runTask: async () => Promise.reject(new Error("none")),
    });

    // A human edits the incident while the model is thinking: the review's commit is refused.
    interfere = () => incidents.put({ ...incidents.get("inc-1" as IncidentId)!, next_action: "Human edit" });
    await runtime.tickIncidents();
    expect(incidents.get("inc-1" as IncidentId)?.status).toBe("DETECTED");
    expect(await incidents.decisionRecords("inc-1" as IncidentId, "PLAN")).toEqual([]);
    expect(await incidents.decisionRecords("inc-1" as IncidentId, "APPROVAL_REQUEST")).toEqual([]);
    // Nor does it advance the subject's plan revision.
    expect(revisions.revisions.get("pol-1")?.plan_rev).toBe(view.pins.plan_rev);

    interfere = null;
    clock.advance(DEFAULT_SCHEDULER_POLICY.leaseMs + 1);
    await runtime.tickIncidents();
    expect(incidents.get("inc-1" as IncidentId)?.status).toBe("INVESTIGATING");
    const plans = await incidents.decisionRecords("inc-1" as IncidentId, "PLAN");
    expect(plans).toHaveLength(1);
    expect(plans[0]!.body).toMatchObject({ incident_id: "inc-1", revision: 1 });
    expect(await incidents.decisionRecords("inc-1" as IncidentId, "APPROVAL_REQUEST")).toEqual([
      expect.objectContaining({ kind: "APPROVAL_REQUEST", body: expect.objectContaining({ scope: "substitute_product", subject_id: "pol-1" }) }),
    ]);
    // The committed plan is now the subject's plan revision, so an approval of the request's pins can authorize
    // the action: the gateway compares exactly these pins with the subject's current revisions.
    const [request] = await incidents.decisionRecords("inc-1" as IncidentId, "APPROVAL_REQUEST");
    const planId = (plans[0]!.body as { plan_id: string }).plan_id;
    expect((request!.body as { pins: { plan_rev: string } }).pins.plan_rev).toBe(planId);
    expect(revisions.revisions.get("pol-1")).toEqual({ ...view.pins, plan_rev: planId });
  });
});

describe("approval request records", () => {
  const request = {
    approval_request_id: "apr-req-inc-1-substitute_product-plan-r1", incident_id: "inc-1", recovery_plan_id: null, subject_id: "pol-1",
    scope: "substitute_product", required_role: "ENGINEER_OF_RECORD", pins: { offer_rev: "o1", plan_rev: "plan-r1" },
    expires_at: "2026-12-15T09:00:00.000Z", rationale: "r", evidence_refs: [],
  } as never as Parameters<typeof approvalRequestRecordId>[0];
  const record = (id: string, body = request): DecisionRecord => ({ id, kind: "APPROVAL_REQUEST", body: body as never });
  const now = new Date(T0);

  it("gives a request with changed pins a new record while re-asking for the same thing keeps one", () => {
    const first = approvalRequestRecordId(request, [], now);
    expect(approvalRequestRecordId({ ...request, rationale: "reworded", expires_at: "2026-12-16T00:00:00.000Z" }, [record(first)], now)).toBe(first);
    const revised = approvalRequestRecordId({ ...request, pins: { ...request.pins, offer_rev: "o2" } }, [record(first)], now);
    expect(revised).not.toBe(first);
    expect(revised.startsWith(request.approval_request_id)).toBe(true);
  });

  it("issues the next generation once the committed copy has expired", () => {
    const first = approvalRequestRecordId(request, [], now);
    const later = new Date("2026-12-15T10:00:00Z");
    expect(approvalRequestRecordId(request, [record(first)], later)).toBe(`${first}:2`);
  });

  it("pins the tasks a replanning turn dispatches to the plan its commit makes current, so they are not STALE", async () => {
    const usage = { model: "scripted", tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 };
    const view: IncidentView = { severity: "CRITICAL", project_id: "proj-1", package_id: "pkg-1", po_line_id: "pol-1", subject_id: "pol-1", pins: { plan_rev: "plan-r1", schedule_rev: "s1" }, recent_events: [] };
    const replan: NonNullable<OperatorDeciderOptions["invoker"]> = async () => ({
      result: {
        action_kind: "TRANSITION", next_status: "INVESTIGATING", reason: "replan", next_action: "Investigate", next_review_hours: 2,
        parallel_specialists: ["S1_DELIVERY_RISK"], proposed_actions: [], replan_reason: "New plan",
        replan_steps: [{ step_id: "s1", seq: 1, kind: "SPECIALIST_CALL", title: "S1", depends_on: [], status: "PENDING", rationale: "risk", evidence_refs: [] }],
      } as never,
      usage,
    });
    const clock = new VirtualClock(T0);
    const tasks = new MemoryTaskQueue();
    const revisions = new MemoryGatewayStore(() => clock.now());
    await revisions.setRevisions("pol-1", { ...view.pins });
    const incidents = new MemoryIncidentQueue(undefined, tasks, revisions);
    incidents.put(detected("inc-2"));
    const decide = operatorDecider({
      operator: { invoker: replan }, clock, world: { view: async () => view },
      registry: { S1_DELIVERY_RISK: { prepare: () => ({ po_line_id: "pol-1" }), run: async () => Promise.reject(new Error("not run")) } },
      tasks, receipts: new MemoryReceiptReader(new MemoryGatewayStore()), incidents,
    });
    const runtime = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "w1", incidents, tasks, outbox: NO_OUTBOX, receipts: new MemoryReceiptReader(new MemoryGatewayStore()), audit: new MemoryAuditLog(), decide, runTask: async () => Promise.reject(new Error("none")),
    });
    await runtime.tickIncidents();
    const [task] = await tasks.forIncident("inc-2" as IncidentId);
    const current = revisions.revisions.get("pol-1")!;
    expect(current.plan_rev).not.toBe(view.pins.plan_rev);
    expect(task!.pin.plan_rev).toBe(current.plan_rev);
    expect(pinStillCurrent(task!.pin, current)).toBe(true);
  });

  it("keeps the replacement request with current pins in the human queue through the commit", async () => {
    const tasks = new MemoryTaskQueue();
    const incidents = new MemoryIncidentQueue(undefined, tasks);
    incidents.put(detected("inc-1"));
    const leaseAndCommit = async (pins: Record<string, string>, at: Date) => {
      const body = { ...request, pins };
      const [lease] = await incidents.claimDue("w1", at, 60_000, 1);
      const committed = await incidents.decisionRecords("inc-1" as IncidentId, "APPROVAL_REQUEST");
      const id = approvalRequestRecordId(body, committed, at);
      await incidents.commit(lease!, at, { ...lease!.row, next_review_at: at }, [], [], [record(id, body)]);
    };
    await leaseAndCommit({ offer_rev: "o1", plan_rev: "plan-r1" }, now);
    await leaseAndCommit({ offer_rev: "o2", plan_rev: "plan-r1" }, new Date(now.getTime() + 61_000));
    const queue = await incidents.decisionRecords("inc-1" as IncidentId, "APPROVAL_REQUEST");
    expect(queue.map((r) => (r.body as { pins: { offer_rev: string } }).pins.offer_rev)).toEqual(["o1", "o2"]);
  });
});

describe("reopened incident assessment dispatch", () => {
  it("excludes prior evidence and durably queues S1/S2 once for the reopen generation", async () => {
    const clock = new VirtualClock(T0);
    const generation = "reopen:inc-1:v8";
    const view: IncidentView = {
      severity: "CRITICAL", project_id: "proj-1", package_id: "pkg-1", po_line_id: "pol-1",
      subject_id: "pol-1", pins: { plan_rev: generation, schedule_rev: "sched-2" }, recent_events: [],
    };
    const tasks = new MemoryTaskQueue();
    tasks.put({
      id: "old-s1" as TaskId, incident_id: "inc-1" as IncidentId, specialist: "S1_DELIVERY_RISK",
      input: {}, pin: { schedule_rev: "sched-1" }, status: "COMPLETED", attempts: 1,
      available_at: new Date(T0), result: { status: "OK", input_versions: { schedule_rev: "sched-1" } } as never, error: null,
    });
    const incidents = new MemoryIncidentQueue(undefined, tasks);
    incidents.put(detected("inc-1", { status: "INVESTIGATING", next_action: "Reassess delay" }));
    const revisions = new MemoryGatewayStore(() => clock.now());
    await revisions.setRevisions("pol-1", { plan_rev: generation, schedule_rev: "sched-2" });
    const captured: { promptSnapshot?: { specialist_results: Array<{ specialist: string; pin_matches: boolean }> } } = {};
    let operatorCalls = 0;
    const usage = { model: "scripted", tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 };
    const decide = operatorDecider({
      operator: { invoker: async (_system, prompt) => {
        operatorCalls++;
        const json = prompt.split("<WORLD_SNAPSHOT>\n")[1]!.split("\n</WORLD_SNAPSHOT>")[0]!;
        captured.promptSnapshot = JSON.parse(json);
        return { result: { action_kind: "HOLD", reason: "Wait for fresh assessment", parallel_specialists: [], proposed_actions: [] } as never, usage };
      } },
      clock,
      world: { view: async () => view },
      registry: {
        S1_DELIVERY_RISK: { prepare: () => ({ po_line_id: "pol-1", schedule_rev: "sched-2" }), run: async () => Promise.reject(new Error("not run")) },
        S2_INVESTIGATION: { prepare: (_view, incident) => ({ po_line_id: "pol-1", case_id: incident.id }), run: async () => Promise.reject(new Error("not run")) },
      },
      tasks, receipts: new MemoryReceiptReader(new MemoryGatewayStore()), incidents,
    });
    const runtime = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "w1", incidents, tasks, outbox: NO_OUTBOX,
      receipts: new MemoryReceiptReader(new MemoryGatewayStore()), audit: new MemoryAuditLog(), decide,
      runTask: async () => Promise.reject(new Error("none")),
    });

    await runtime.tickIncidents();
    let all = await tasks.forIncident("inc-1" as IncidentId);
    expect(operatorCalls).toBe(0);
    expect(all.filter((task) => task.pin.plan_rev === generation).map((task) => task.specialist).sort()).toEqual([
      "S1_DELIVERY_RISK", "S2_INVESTIGATION",
    ]);

    // The next review can consume the new generation; a repeated review does not dispatch it again.
    clock.advance(60 * 60_000);
    await runtime.tickIncidents();
    all = await tasks.forIncident("inc-1" as IncidentId);
    expect(operatorCalls).toBe(1);
    expect(captured.promptSnapshot?.specialist_results).toContainEqual(expect.objectContaining({ specialist: "S1_DELIVERY_RISK", pin_matches: false }));
    expect(all.filter((task) => task.pin.plan_rev === generation)).toHaveLength(2);
  });

  it("replans from fresh S1/S2, waits for S6, then reaches approval with the new plan pin", async () => {
    const clock = new VirtualClock(T0);
    const generation = "reopen:inc-2:v6";
    const revisions = new MemoryGatewayStore(() => clock.now());
    const tasks = new MemoryTaskQueue();
    const incidents = new MemoryIncidentQueue(undefined, tasks, revisions);
    await revisions.setRevisions("pol-2", { plan_rev: generation, schedule_rev: "sched-3" });
    const view: IncidentView = {
      severity: "CRITICAL", project_id: "proj-1", package_id: "pkg-1", po_line_id: "pol-2",
      subject_id: "pol-2", pins: revisions.revisions.get("pol-2")!, recent_events: [],
    };
    incidents.put(detected("inc-2", { status: "INVESTIGATING", next_action: "Reassess delay" }));
    const oldPlan = {
      plan_id: "plan-inc-2-r1", incident_id: "inc-2", revision: 1, status: "ACTIVE" as const,
      objective: "Prior delay", pins: { plan_rev: "plan-inc-2-r1" }, steps: [],
      created_at: T0, updated_at: T0,
    };
    incidents.records.set("old-plan", { incident_id: "inc-2" as IncidentId, record: { id: "old-plan", kind: "PLAN", body: oldPlan } });
    tasks.put({
      id: "old-s2" as TaskId, incident_id: "inc-2" as IncidentId, specialist: "S2_INVESTIGATION",
      input: {}, pin: { schedule_rev: "sched-2" }, status: "COMPLETED", attempts: 1,
      available_at: new Date(T0), result: { status: "OK", input_versions: { schedule_rev: "sched-2" } } as never, error: null,
    });
    const registry = {
      S1_DELIVERY_RISK: { prepare: () => ({ po_line_id: "pol-2" }), run: async (task: TaskRecord) => ({ status: "OK", evidence: [], input_versions: task.pin }) as never },
      S2_INVESTIGATION: { prepare: () => ({ po_line_id: "pol-2" }), run: async (task: TaskRecord) => ({ status: "OK", evidence: [], input_versions: task.pin }) as never },
      S6_RECOVERY_PLANNER: { prepare: () => ({ incident_id: "inc-2" }), run: async (task: TaskRecord) => ({ status: "OK", evidence: [], input_versions: task.pin }) as never },
    };
    const runtime = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "w1", incidents, tasks, outbox: NO_OUTBOX,
      receipts: new MemoryReceiptReader(new MemoryGatewayStore()), audit: new MemoryAuditLog(),
      decide: operatorDecider({ operator: {}, clock, world: { view: async () => ({ ...view, pins: revisions.revisions.get("pol-2")! }) }, registry, tasks, receipts: new MemoryReceiptReader(new MemoryGatewayStore()), incidents }),
      runTask: specialistRunner(registry),
    });

    await runtime.tickIncidents();
    await runtime.tickTasks();
    await runtime.tickTasks();
    clock.advance(60 * 60_000);
    await runtime.tickIncidents();
    expect(incidents.get("inc-2" as IncidentId)?.status).toBe("PLANNING");
    const currentPlanId = revisions.revisions.get("pol-2")?.plan_rev;
    expect(currentPlanId).toBe("plan-inc-2-r2");
    expect((await tasks.forIncident("inc-2" as IncidentId)).find((task) => task.specialist === "S6_RECOVERY_PLANNER")?.pin.plan_rev).toBe(currentPlanId);

    await runtime.tickTasks();
    clock.advance(2 * 60 * 60_000);
    await runtime.tickIncidents();
    expect(incidents.get("inc-2" as IncidentId)?.status).toBe("AWAITING_APPROVAL");
    const approvalRequest = await incidents.decisionRecords("inc-2" as IncidentId, "APPROVAL_REQUEST");
    expect(approvalRequest).toEqual([expect.objectContaining({
      body: expect.objectContaining({ recovery_plan_id: currentPlanId, pins: expect.objectContaining({ plan_rev: currentPlanId }) }),
    })]);
  });
});

describe("specialist versions in their own vocabulary", () => {
  it("files own-vocabulary revisions apart from the subject pin, so a current result is not marked STALE", async () => {
    const clock = new VirtualClock(T0);
    const pin = { requirement_rev: "reqset-chwp-r3", schedule_rev: "sched-7" };
    const tasks = new MemoryTaskQueue(() => pin);
    const incidents = new MemoryIncidentQueue(undefined, tasks);
    const registry = {
      S3_COMPLIANCE: { prepare: () => ({}), ownVersions: ["requirement_rev", "config_rev"], run: async () => ({ status: "COMPLETED", input_versions: { requirement_rev: "3", config_rev: "1" } }) as never },
      S6_RECOVERY_PLANNER: { prepare: () => ({}), ownVersions: ["requirement_rev"], run: async () => ({ status: "COMPLETED", input_versions: { requirement_rev: "reqset-chwp@3", schedule_rev: "sched-6" } }) as never },
    };
    const runtime = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "w1", incidents, tasks, outbox: NO_OUTBOX, receipts: new MemoryReceiptReader(new MemoryGatewayStore()), audit: new MemoryAuditLog(), decide: holdForever, runTask: specialistRunner(registry),
    });
    const queued = (id: string, specialist: TaskRecord["specialist"]): TaskRecord => ({
      id: id as TaskId, incident_id: "inc-1" as IncidentId, specialist, input: {}, pin, status: "QUEUED", attempts: 0, available_at: new Date(T0), result: null, error: null,
    });
    tasks.insert(queued("t-s3", "S3_COMPLIANCE"));
    tasks.insert(queued("t-s6", "S6_RECOVERY_PLANNER"));
    await runtime.tickTasks();
    await runtime.tickTasks();
    const [s3, s6] = await tasks.forIncident("inc-1" as IncidentId);
    expect(s3).toMatchObject({ status: "COMPLETED", result: { input_versions: { "S3_COMPLIANCE.requirement_rev": "3", "S3_COMPLIANCE.config_rev": "1" } } });
    // The subject-vocabulary key S6 still reports is compared: a schedule it read that is not the pinned one is STALE.
    expect(s6).toMatchObject({ status: "STALE", result: { input_versions: { "S6_RECOVERY_PLANNER.requirement_rev": "reqset-chwp@3", schedule_rev: "sched-6" } } });
  });
});

describe("pinStillCurrent", () => {
  it("requires the current assessment generation and rejects pinned revisions removed from the subject", () => {
    // A reopen advances plan_rev; even legacy tasks that did not pin it are no longer valid evidence.
    expect(pinStillCurrent({ offer_rev: "o1", config_rev: "c1" }, { offer_rev: "o1", config_rev: "c1", plan_rev: "reopen:inc-1:v4" })).toBe(false);
    expect(pinStillCurrent({ offer_rev: "o1", config_rev: "c1" }, { offer_rev: "o1", config_rev: "c1", plan_rev: "p9" })).toBe(true);
    expect(pinStillCurrent({ offer_rev: "o1", config_rev: "c1" }, { config_rev: "c1" })).toBe(false);
    expect(pinStillCurrent({ offer_rev: "o1" }, { offer_rev: "o2" })).toBe(false);
  });
});

describe("live specialists read recorded world facts", () => {
  const NOW = new Date("2026-12-01T09:00:00Z");
  const incident = detected("INC-DEMO");
  const task = (specialist: TaskRecord["specialist"], input: unknown): TaskRecord => ({
    id: "t" as TaskId, incident_id: incident.id, specialist, input, pin: {}, status: "RUNNING", attempts: 1, available_at: NOW, result: null, error: null,
  });
  const base: IncidentView = { severity: "CRITICAL", project_id: "proj-demo", package_id: "pkg-demo", po_line_id: "pol-demo", subject_id: "pol-demo", pins: {}, recent_events: [] };

  it("S5 forecasts from the recorded supplier quote and dates rather than the market prior", async () => {
    const registry = liveSpecialists({ now: () => NOW, leadTime: { data: loadLeadTimeData() } });
    const entry = registry.S5_LEAD_TIME_FORECAST!;
    expect(entry.prepare(base, incident)).toBeNull();
    const lead_time = {
      product_class: "hvac_centrifugal_pump" as const,
      config_flags: { stocked: false },
      quote: { lead_time_weeks_min: null, lead_time_weeks_max: 6, basis: "ARO" as const, evidence_ref: "offer-a" },
      order_date: "2026-12-01",
      need_by_date: "2027-01-20",
    };
    const input = entry.prepare({ ...base, refs: { lead_time } }, incident);
    expect(input).toEqual({ ...lead_time, po_line_id: "pol-demo", case_id: "INC-DEMO" });
    const result = await specialistRunner(registry)(task("S5_LEAD_TIME_FORECAST", input));
    expect(result.result).toMatchObject({ source: "quote_conformal", p50_weeks: 6, p_by_date: { date: "2027-01-20" } });
  });

  it("S6 compares the recorded candidate options with the real planner and recommends one", async () => {
    const delivery = asId<ActivityId>("act-delivery");
    const receipt = asId<ActivityId>("act-inspect");
    const need = asId<ActivityId>("act-install");
    const evidence: SourceRef = {
      ref_id: "sandbox.recovery.opt-fast", kind: "quote", uri: "sandbox://quotes/recovery", title: "Synthetic recovery estimates",
      content_hash: "sha256:" + "1".repeat(64), retrieved_at: "2026-11-30T10:00:00Z", locator: {},
      excerpt: "Synthetic recovery estimates for pipeline testing.", trust_tier: "synthetic",
    };
    type Context = NonNullable<Awaited<ReturnType<RecoverySource["getContext"]>>>;
    const context: Context = {
      incidentVersion: 5, projectId: "proj-demo", packageId: "pkg-demo", timezone: "UTC", requirementSet: { id: "reqset-demo", revision: 2 },
      targetDate: "2026-12-11", requiredUsableDate: "2026-12-09", readinessBufferDays: 2, needActivityId: need,
      requiredQuantity: 2, acceptedQuantity: 0,
      original: { poLineId: "pol-demo", configId: "cfg-original", version: 2, forecastArrival: "2026-12-11", availableQuantity: 2 },
      schedule: {
        revision: "sched-current", forecasts: [{ activityId: delivery, date: "2026-12-11" }], distributions: [],
        deliveryActivityIds: [delivery], actualFinishes: [], supplyActivityIds: [],
        network: {
          startDate: "2026-12-01", calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"], holidays: [] },
          activities: [{ id: delivery, durationWorkdays: 1 }, { id: receipt, durationWorkdays: 1 }, { id: need, durationWorkdays: 2 }],
          dependencies: [{ predecessorId: delivery, successorId: receipt }, { predecessorId: receipt, successorId: need }],
        },
      },
    };
    const workdays = { approval_workdays: 1, logistics_workdays: 1, inspection_workdays: 1 };
    const source: RecoverySource = {
      getContext: async () => context,
      getOffer: async (_c, id) => (id === "fast" ? {
        offerId: "fast", configId: "cfg-fast", configRevision: 3, revision: 2, quantity: 2, arrivalDate: "2026-12-03",
        quotedAt: "2026-11-30T10:00:00Z", expiresAt: "2026-12-09T10:00:00Z", failedRequirements: [], unknownRequirements: [], source: evidence, complianceSources: [evidence],
      } : null),
      getScenario: async (_c, rev) => ({ ...context.schedule, revision: rev }),
      getEstimate: async (ref) => (ref === evidence.ref_id ? {
        incident_id: "INC-DEMO", option_id: "opt-fast", kind: "SUBSTITUTE", lots: [{ quantity: 2, offer_id: "fast" }],
        cost_delta: { amount_minor: 10000, currency: "USD" }, timing: workdays, source: evidence,
      } : null),
    };
    const registry = liveSpecialists({ now: () => NOW, recovery: { source, iterations: 100 } });
    const entry = registry.S6_RECOVERY_PLANNER!;
    // Nothing recorded to compare: not dispatched, rather than run with an empty option list.
    expect(entry.prepare(base, incident)).toBeNull();
    const recovery = {
      options_hint: [{
        option_id: "opt-fast", kind: "SUBSTITUTE" as const, lots: [{ quantity: 2, offer_id: "fast" }],
        timing: { ...workdays, source: evidence }, cost_delta: { amount_minor: 10000, currency: "USD", source: evidence },
      }],
      constraints: { budget_ceiling: { amount_minor: 20000, currency: "USD" } },
    };
    const input = entry.prepare({ ...base, refs: { recovery } }, incident);
    expect(input).toEqual({ ...recovery, incident_id: "INC-DEMO" });
    const result = await specialistRunner(registry)(task("S6_RECOVERY_PLANNER", input));
    expect(result.result).toMatchObject({ recommended: "opt-fast", options: [expect.objectContaining({ option_id: "opt-fast", p_on_time: 1 })] });
  });
});
