// ANC-52: the demo delay event driven end to end through the wired pipeline, deterministic and offline.
// ingestEvent -> delayIncidentTrigger -> tickIncidents (OperatorDecider) -> tickTasks (specialist registry)
// -> approval request -> scripted human approval -> tickOutbox (ExecutionGateway + SandboxExternalAdapter) -> verify.
// The operator is a scripted invoker (no LLM). S5 and S7 are the real specialists over repo data; S1, S2, S3 and S6
// are deterministic fakes standing in for their world-store snapshots. Every event is a synthetic sandbox fixture.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EventNormalizer, type IncidentId, type NormalizedEvent, type SpecialistResult } from "@pactline/domain";
import { loadLeadTimeData, type ApprovalRequest, type OperatorDeciderOptions, type OperatorSpecialist, type OperatorWorldSnapshot } from "@pactline/agent-workers";
import { ExecutionGateway, MemoryGatewayStore, SandboxExternalAdapter, type RevisionPins } from "@pactline/execution-gateway";
import {
  IncidentRuntime,
  MemoryAuditLog,
  MemoryEventStore,
  MemoryIncidentQueue,
  MemoryReceiptReader,
  MemoryTaskQueue,
  VirtualClock,
  type TaskRecord,
} from "@pactline/incident-runtime";
import {
  delayIncidentTrigger,
  liveSpecialists,
  operatorDecider,
  specialistRunner,
  type DelayImpact,
  type IncidentView,
  type SpecialistRegistry,
} from "@pactline/incident-runtime/pipeline";

// Keyed on the resolved PO line, not on the fixture's vendor-supplied correlation_id.
const INC = "inc:pol-pump-001" as IncidentId;
const SUBJECT = "pol-pump-001";
const OFFER_ID = "offer-demo-pump-a";
const APPROVAL_ID = "appr-eor-demo-pump-001";
const PINS: Required<RevisionPins> = {
  requirement_rev: "reqset-chwp-r3",
  config_rev: "cfg-bg-e1510-r1",
  offer_rev: "offer-demo-pump-a-r1",
  plan_rev: "plan-chwp-r1",
  schedule_rev: "sched-r7",
};
const INVESTIGATE: OperatorSpecialist[] = ["S1_DELIVERY_RISK", "S2_INVESTIGATION", "S5_LEAD_TIME_FORECAST"];
const PLAN: OperatorSpecialist[] = ["S3_COMPLIANCE", "S6_RECOVERY_PLANNER", "S7_VENDOR_PREQUAL"];

function fixture(file: string, patch: Partial<Record<string, unknown>> = {}): NormalizedEvent {
  const raw = JSON.parse(readFileSync(new URL(`../../../data/fixtures/demo-events/${file}`, import.meta.url), "utf8")) as Record<string, unknown>;
  const normalized = EventNormalizer.normalize({ ...raw, ...patch });
  if (!normalized.event) throw new Error(`${file}: ${normalized.error}`);
  return normalized.event;
}

/** A specialist that answers from a fixed result and reports exactly the revisions it was pinned to. */
const fake = (name: string, result: unknown) => ({
  prepare: (view: IncidentView) => ({ po_line_id: view.po_line_id }),
  run: async (task: TaskRecord): Promise<SpecialistResult> => ({
    specialist: name,
    version: "0.0.0-fake",
    run_id: `run-${task.id}`,
    case_id: task.incident_id,
    idempotency_key: `sha256:${"0".repeat(64)}`,
    status: "OK",
    result,
    findings: [],
    confidence: { score: 0.9, method: "deterministic", tier: "PROBABLE", evidence_coverage: 1, reason: "sandbox fake" },
    evidence: [],
    handoff: null,
    next_suggested: [],
    assumptions: [],
    input_versions: { ...task.pin },
    generated_at: "2026-12-14T09:05:00.000Z",
    model_usage: [],
    assertions: [],
  }),
});

type Invoker = NonNullable<OperatorDeciderOptions["invoker"]>;
const read = (user: string): OperatorWorldSnapshot =>
  JSON.parse(user.slice(user.indexOf("<WORLD_SNAPSHOT>") + 16, user.indexOf("</WORLD_SNAPSHOT>"))) as OperatorWorldSnapshot;
const step = (over: Record<string, unknown>) => ({ reason: "scripted", next_review_hours: 2, parallel_specialists: [], proposed_actions: [], ...over });
const to = (next_status: string, over: Record<string, unknown> = {}) => step({ action_kind: "TRANSITION", next_status, next_action: `Work ${next_status}`, ...over });
const hold = (next_review_hours = 2) => step({ action_kind: "HOLD", next_action: "Wait", next_review_hours });
const latest = (s: OperatorWorldSnapshot, type: string) => Math.max(0, ...s.recent_events.filter((e) => e.type === type).map((e) => Date.parse(e.occurred_at)));
const fresh = (s: OperatorWorldSnapshot, names: OperatorSpecialist[]) => names.every((n) => s.specialist_results.some((r) => r.specialist === n && r.pin_matches));

/** The operator's policy, scripted: investigate with S1/S2/S5, plan with S3/S6/S7, ask, execute, verify, close. */
const operatorScript: Invoker = async (_system, user) => {
  const s = read(user);
  const result = ((): Record<string, unknown> => {
    switch (s.incident.status) {
      case "DETECTED":
        return to("INVESTIGATING", { parallel_specialists: INVESTIGATE });
      case "INVESTIGATING":
        return fresh(s, INVESTIGATE) ? to("PLANNING", { parallel_specialists: PLAN }) : hold();
      case "PLANNING":
        return fresh(s, PLAN)
          ? to("AWAITING_APPROVAL", {
              next_review_hours: 4,
              approval_request: { scope: "substitute_product", required_role: "ENGINEER_OF_RECORD", rationale: "Substitute the compliant offer", ttl_hours: 24, evidence_refs: [] },
            })
          : hold();
      case "AWAITING_APPROVAL":
        return s.approval_id
          ? to("EXECUTING", { proposed_actions: [{ action_type: "substitute_product", arguments: { offer_id: OFFER_ID, qty: 2 }, tainted_arguments: [], approval_id: s.approval_id, reason: "Approved substitution" }] })
          : hold(4);
      case "EXECUTING":
        return latest(s, "ActionConfirmed") ? to("MITIGATED", { next_review_hours: 24 }) : hold();
      case "MITIGATED":
        if (latest(s, "VendorCommitmentChanged") > latest(s, "ActionConfirmed")) return to("INVESTIGATING", { parallel_specialists: INVESTIGATE });
        return latest(s, "ShipmentReceived") ? to("VERIFYING") : hold(24);
      case "VERIFYING":
        // Closes as soon as any inspection is on record: the runtime, not this script, holds the line on accepted_qty.
        return latest(s, "InspectionCompleted") ? to("CLOSED") : hold();
      default:
        return hold();
    }
  })();
  return { result: result as never, usage: { model: "scripted-operator", tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 } };
};

function pipeline(impact: DelayImpact = { po_line_id: SUBJECT, severity: "CRITICAL", required_qty: 2 }) {
  const clock = new VirtualClock("2026-12-14T09:05:00Z");
  const store = new MemoryGatewayStore(() => clock.now());
  const adapter = new SandboxExternalAdapter();
  const gateway = new ExecutionGateway({ store, adapter, clock: () => clock.now() });
  const events = new MemoryEventStore();
  const audit = new MemoryAuditLog();
  const human = { granted: false };
  const current = (subject: string | null | undefined): RevisionPins => store.revisions.get(subject ?? "") ?? {};
  // The task table re-checks a result against the subject's current revisions inside the completion.
  const tasks = new MemoryTaskQueue((t) => Object.fromEntries(Object.keys(t.pin).map((k) => [k, current(t.subject_id)[k as keyof RevisionPins]])) as TaskRecord["pin"]);
  const incidents = new MemoryIncidentQueue(() => ({ has_valid_waiver: false, has_valid_approval: human.granted, approval_expired: false }), tasks);
  const calls: string[] = [];
  const counted = (name: OperatorSpecialist, entry: SpecialistRegistry[OperatorSpecialist]) => ({
    prepare: entry!.prepare,
    run: (t: TaskRecord) => (calls.push(name), entry!.run(t)),
  });
  const live = liveSpecialists({ now: () => clock.now(), leadTime: { data: loadLeadTimeData() }, vendorPrequal: { registry: [] } });
  const registry: SpecialistRegistry = {
    S1_DELIVERY_RISK: counted("S1_DELIVERY_RISK", fake("s1_delivery_risk", { impact: "CRITICAL", p_on_time: 0.18 })),
    S2_INVESTIGATION: counted("S2_INVESTIGATION", fake("investigation", { cause: "MANUFACTURING_BACKLOG" })),
    S3_COMPLIANCE: counted("S3_COMPLIANCE", fake("spec_submittal_compliance", { verdict: "PASS" })),
    S5_LEAD_TIME_FORECAST: counted("S5_LEAD_TIME_FORECAST", live.S5_LEAD_TIME_FORECAST),
    S6_RECOVERY_PLANNER: counted("S6_RECOVERY_PLANNER", fake("recovery_planner", { recommended: "SUBSTITUTE" })),
    S7_VENDOR_PREQUAL: counted("S7_VENDOR_PREQUAL", live.S7_VENDOR_PREQUAL),
  };

  const view = async (): Promise<IncidentView> => ({
    severity: impact.severity,
    project_id: "proj-hvac-demo-001",
    package_id: "pkg-chwp",
    po_line_id: SUBJECT,
    subject_id: SUBJECT,
    pins: { ...current(SUBJECT) },
    ...(human.granted ? { approval_id: APPROVAL_ID } : {}),
    recent_events: [
      ...events.events.filter((e) => e.subject_id === SUBJECT).map((e) => ({ event_id: e.event_id, type: e.type, occurred_at: e.occurred_at.toISOString(), summary: `${e.type} from ${e.source}`, tainted_fields: e.tainted_fields })),
      ...[...store.receipts.values()]
        .filter((r) => r.incident_id === INC && r.status === "CONFIRMED")
        .map((r) => ({ event_id: r.receipt_id, type: "ActionConfirmed", occurred_at: (r.confirmed_at ?? clock.now()).toISOString(), summary: `${r.action_type} confirmed`, tainted_fields: [] })),
    ],
    refs: {
      // The supplier's confirmed quote for the substitute (sandbox offer row) and the line's order and need dates.
      lead_time: {
        product_class: "hvac_centrifugal_pump",
        quote: { lead_time_weeks_min: 2, lead_time_weeks_max: 3, basis: "ARO", evidence_ref: "sandbox://offers/offer-demo-pump-a" },
        order_date: "2026-12-14",
        need_by_date: "2027-01-06",
      },
      vendor: { id: "ven-001", jurisdiction: "IN", scope: "supply" },
    },
  });

  const runtime = new IncidentRuntime(clock, events, {
    workerId: "pipeline-e2e",
    incidents,
    tasks,
    outbox: gateway,
    receipts: new MemoryReceiptReader(store),
    audit,
    decide: operatorDecider({
      operator: { invoker: operatorScript },
      clock,
      registry,
      tasks,
      receipts: new MemoryReceiptReader(store),
      incidents,
      world: { view },
    }),
    runTask: specialistRunner(registry),
    onEvent: delayIncidentTrigger({ incidents, assess: async () => impact }),
  });

  /** The human approval queue: approval requests committed with the operator's reviews. */
  const requests = async () => (await incidents.decisionRecords(INC, "APPROVAL_REQUEST")).map((r) => r.body as unknown as ApprovalRequest);

  /** The engineer of record approves exactly the revisions the operator asked about. */
  const approve = async () => {
    const request = (await requests()).at(-1)!;
    await store.setApproval({
      approval_id: APPROVAL_ID,
      granted_by: "eor-mech-01",
      granted_role: "ENGINEER_OF_RECORD",
      granted_at: clock.now(),
      expires_at: new Date(clock.now().getTime() + 7 * 86_400_000),
      pins: { ...request.pins },
      scope: request.scope,
      subject_id: request.subject_id,
    });
    human.granted = true;
  };

  /** One pass of all four ticks, then the clock moves to the next due review. */
  const tick = async () => {
    await runtime.tickIncidents();
    await runtime.tickTasks();
    await runtime.tickOutbox();
  };
  const status = () => incidents.get(INC)?.status;
  const runUntil = async (done: () => boolean, rounds = 20) => {
    for (let i = 0; i < rounds && !done(); i++) {
      await tick();
      if (done()) break;
      const due = incidents.get(INC)?.next_review_at?.getTime() ?? clock.now().getTime();
      clock.advance(Math.max(due - clock.now().getTime(), 60_000));
    }
    expect(done(), `stuck in ${status()}`).toBe(true);
  };
  const ingest = async (event: NormalizedEvent) => {
    if (event.received_at > clock.now()) clock.advance(event.received_at.getTime() - clock.now().getTime());
    return runtime.ingestEvent(event);
  };

  return { clock, store, adapter, tasks, incidents, audit, human, calls, runtime, approve, tick, status, runUntil, ingest, requests };
}

async function seedWorld(p: ReturnType<typeof pipeline>) {
  await p.store.setRevisions(SUBJECT, { ...PINS });
  await p.store.setOffer({ offer_rev: PINS.offer_rev, expires_at: new Date("2027-01-31T00:00:00Z") });
}

/** Drives the demo delay from ingest to an approved, confirmed substitution (MITIGATED). */
async function toMitigated(p: ReturnType<typeof pipeline>) {
  await seedWorld(p);
  expect(await p.ingest(fixture("01-vendor-delay.json"))).toMatchObject({ success: true });
  expect(p.status()).toBe("DETECTED");
  await p.runUntil(() => p.status() === "AWAITING_APPROVAL");
  await p.tick();
  expect(p.status()).toBe("AWAITING_APPROVAL");
  await p.approve();
  await p.runUntil(() => p.status() === "MITIGATED");
}

describe("ANC-52 end-to-end pipeline", () => {
  it("drives the demo delay from ingest through specialists, approval, sandbox dispatch and verified closure", async () => {
    const p = pipeline();
    const path: string[] = [];
    const record = () => p.status() !== path.at(-1) && path.push(p.status()!);
    const runUntil = p.runUntil;
    p.runUntil = async (done, rounds) => runUntil(() => (record(), done()), rounds);

    await toMitigated(p);

    // Observe -> Interpret: S1/S2/S5 ran while investigating, S3/S6/S7 while planning, each pinned to the subject's revisions.
    const tasks = await p.tasks.forIncident(INC);
    expect(tasks.map((t) => t.specialist)).toEqual([...INVESTIGATE, ...PLAN]);
    expect(tasks.every((t) => t.status === "COMPLETED" && t.subject_id === SUBJECT)).toBe(true);
    expect(tasks.every((t) => JSON.stringify(t.pin) === JSON.stringify(PINS))).toBe(true);
    expect(p.calls.sort()).toEqual([...INVESTIGATE, ...PLAN].sort());
    // S5 and S7 are the real specialists: S7 has no registry evidence for the vendor and must not claim a PASS.
    const s7 = tasks.find((t) => t.specialist === "S7_VENDOR_PREQUAL")!.result!;
    expect(s7.specialist).toBe("vendor_prequalification");
    expect(s7.status).toBe("NEEDS_HUMAN");
    expect((s7.result as { scorecard: { dimension: string; status: string }[] }).scorecard[0]).toMatchObject({ dimension: "identity", status: "UNKNOWN" });
    // S5 forecasts from the recorded supplier quote, not the market prior.
    const s5 = tasks.find((t) => t.specialist === "S5_LEAD_TIME_FORECAST")!.result!;
    expect(s5.specialist).toBe("lead_time_forecast");
    expect(s5.result).toMatchObject({ source: "quote_conformal", p_by_date: { date: "2027-01-06" } });

    // Plan: the operator asked for a revision-pinned approval; Act: exactly one approved binding write reached the adapter.
    const requests = await p.requests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ scope: "substitute_product", required_role: "ENGINEER_OF_RECORD", subject_id: SUBJECT, pins: PINS });
    const receipts = [...p.store.receipts.values()];
    expect(receipts.map((r) => [r.action_type, r.status, r.approval_id])).toEqual([["substitute_product", "CONFIRMED", APPROVAL_ID]]);
    expect(p.adapter.getOperationCount()).toBe(1);

    // Verify: receipt alone moves to VERIFYING; a partial inspection cannot close the incident.
    await p.ingest(fixture("06-shipment-received.json"));
    await p.runUntil(() => p.status() === "VERIFYING");
    const partial = fixture("07-inspection-completed.json", { source_event_id: "pump-inspection-001-partial-v1", event_id: "0b1f6a8e-6c1e-5c51-9a55-000000000001" });
    await p.ingest(partial);
    p.incidents.put({ ...p.incidents.get(INC)!, accepted_qty: 1 });
    p.clock.advance(2 * 3_600_000);
    await p.tick();
    expect(p.status()).toBe("VERIFYING");
    expect(p.audit.entries.filter((e) => e.kind === "DECISION_REJECTED").map((e) => e.detail)).toEqual([
      "Rejected decision: CLOSED requires accepted_qty >= required_qty OR valid waiver + schedule disposition",
    ]);

    await p.ingest(fixture("07-inspection-completed.json"));
    p.incidents.put({ ...p.incidents.get(INC)!, accepted_qty: 2 });
    await p.runUntil(() => p.status() === "CLOSED");

    expect(path).toEqual(["DETECTED", "INVESTIGATING", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "MITIGATED", "VERIFYING", "CLOSED"]);
    expect(p.incidents.get(INC)).toMatchObject({ accepted_qty: 2, required_qty: 2 });
    expect(p.adapter.getOperationCount()).toBe(1);
    expect(p.audit.entries.filter((e) => e.kind === "ESCALATED" || e.kind === "ACTION_REJECTED")).toEqual([]);
  });

  it("reopens a mitigated incident on a second delay and re-dispatches pinned investigation", async () => {
    const p = pipeline();
    await toMitigated(p);
    const before = (await p.tasks.forIncident(INC)).length;

    expect(await p.ingest(fixture("08-second-delay.json"))).toMatchObject({ success: true });
    expect(p.incidents.get(INC)!.next_review_at).toEqual(p.clock.now());
    await p.tick();

    expect(p.status()).toBe("INVESTIGATING");
    const again = (await p.tasks.forIncident(INC)).slice(before);
    expect(again.map((t) => t.specialist)).toEqual(INVESTIGATE);
    expect(p.adapter.getOperationCount()).toBe(1);
  });

  it("keeps a specialist result answered against drifted revisions for audit only and never advances on it", async () => {
    const p = pipeline();
    await seedWorld(p);
    await p.ingest(fixture("01-vendor-delay.json"));
    await p.runtime.tickIncidents();
    expect(p.status()).toBe("INVESTIGATING");

    // The schedule is revised after dispatch, before the specialists answer.
    await p.store.setRevisions(SUBJECT, { ...PINS, schedule_rev: "sched-r8" });
    await p.runtime.tickTasks();
    const tasks = await p.tasks.forIncident(INC);
    expect(tasks.map((t) => t.status)).toEqual(["STALE", "STALE", "STALE"]);
    expect(p.audit.entries.filter((e) => e.kind === "STALE_TASK_RESULT")).toHaveLength(3);

    p.clock.advance(2 * 3_600_000);
    await p.runtime.tickIncidents();
    expect(p.status()).toBe("INVESTIGATING");
  });

  it("an approval made stale by an offer revision blocks the binding write", async () => {
    const p = pipeline();
    await seedWorld(p);
    await p.ingest(fixture("01-vendor-delay.json"));
    await p.runUntil(() => p.status() === "AWAITING_APPROVAL");
    await p.approve();
    await p.store.setRevisions(SUBJECT, { ...PINS, offer_rev: "offer-demo-pump-a-r2" });
    p.clock.advance(4 * 3_600_000);
    await p.tick();

    expect(p.status()).not.toBe("EXECUTING");
    expect(p.adapter.getOperationCount()).toBe(0);
    expect(p.audit.entries.find((e) => e.kind === "ESCALATED")?.detail).toMatch(/substitute_product denied/);
  });

  it("a float-absorbed delay opens no incident", async () => {
    const p = pipeline({ po_line_id: SUBJECT, severity: "FLOAT_ABSORBED", required_qty: 2 });
    await seedWorld(p);
    expect(await p.ingest(fixture("10-float-absorbed.json"))).toMatchObject({ success: true });
    expect(p.incidents.get(INC)).toBeUndefined();
    expect(p.calls).toEqual([]);
  });
});
