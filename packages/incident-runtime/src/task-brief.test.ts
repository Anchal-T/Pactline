// ANC-90: the objective and evidence_refs stored with a specialist task reach the specialist unchanged, and a task
// stored without them still runs with the gap named in its result.
import { describe, expect, it } from "vitest";
import { taskBriefGaps, type IncidentId, type SpecialistResult, type StatePin, type TaskId } from "@pactline/domain";
import type { OperatorDeciderOptions } from "@pactline/agent-workers";
import { MemoryGatewayStore } from "@pactline/execution-gateway";
import { IncidentRuntime, MemoryEventStore, VirtualClock } from "./incident-runtime.js";
import { MemoryAuditLog, MemoryIncidentQueue, MemoryReceiptReader, MemoryTaskQueue } from "./memory-stores.js";
import { liveSpecialists } from "./live-specialists.js";
import { operatorDecider, planBrief, specialistRunner, type IncidentView, type SpecialistRegistry } from "./pipeline.js";
import type { Decider, IncidentRecord, Outbox, TaskRecord } from "./ports.js";

const T0 = "2026-12-14T09:05:00Z";
const INC = "inc-1" as IncidentId;
const OBJECTIVE = "Check the revised submittal against the head requirement";
const EVIDENCE = ["doc:submittal-rev-b", "doc:spec-23-21-23"];
const NO_OUTBOX: Outbox = {
  authorize: async () => ({ authorized: true }) as never,
  enqueue: async () => ({ authorized: true }) as never,
  tickOutbox: async () => undefined,
};

const incident = (over: Partial<IncidentRecord> = {}): IncidentRecord => ({
  id: INC,
  status: "INVESTIGATING",
  owner: "operator-decider",
  next_action: "Investigate",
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

const answer = (pin: StatePin): SpecialistResult => ({
  specialist: "compliance",
  version: "1.0.0",
  run_id: "run_01HZX0000000000000000000AA",
  case_id: INC,
  idempotency_key: `sha256:${"0".repeat(64)}`,
  status: "OK",
  result: {},
  findings: [],
  confidence: { tier: "high", score: 0.9, reason: "scripted" },
  evidence: [],
  handoff: null,
  next_suggested: [],
  assumptions: [],
  input_versions: pin,
  generated_at: T0,
  model_usage: [],
  assertions: [],
}) as unknown as SpecialistResult;

/** A specialist that records the task it was handed. */
function capturing(seen: TaskRecord[]): SpecialistRegistry {
  return {
    S3_COMPLIANCE: {
      prepare: () => ({ requirement_set_id: "rs-1", product_config_id: "pc-1" }),
      run: async (task) => {
        seen.push(task);
        return answer(task.pin);
      },
    },
  };
}

function runtime(decide: Decider, registry: SpecialistRegistry) {
  const clock = new VirtualClock(T0);
  const tasks = new MemoryTaskQueue();
  const incidents = new MemoryIncidentQueue(undefined, tasks);
  incidents.put(incident());
  const rt = new IncidentRuntime(clock, new MemoryEventStore(), {
    workerId: "w1", incidents, tasks, outbox: NO_OUTBOX, receipts: new MemoryReceiptReader(new MemoryGatewayStore()),
    audit: new MemoryAuditLog(), decide, runTask: specialistRunner(registry),
  });
  return { rt, tasks };
}

const task = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: "t-1" as TaskId,
  incident_id: INC,
  specialist: "S3_COMPLIANCE",
  input: { requirement_set_id: "rs-1", product_config_id: "pc-1" },
  pin: {},
  status: "QUEUED",
  attempts: 0,
  available_at: new Date(T0),
  result: null,
  error: null,
  ...over,
});

describe("task brief: stored objective and evidence reach the specialist", () => {
  it("hands the objective and evidence_refs a decision stored with the task to the specialist unchanged", async () => {
    const seen: TaskRecord[] = [];
    const decide: Decider = async (_i, now) => ({
      kind: "HOLD",
      next_review_at: new Date(now.getTime() + 3_600_000),
      tasks: [{ specialist: "S3_COMPLIANCE", input: { requirement_set_id: "rs-1", product_config_id: "pc-1" }, pin: {}, objective: OBJECTIVE, evidence_refs: EVIDENCE }],
    });
    const { rt, tasks } = runtime(decide, capturing(seen));
    await rt.tickIncidents();
    const [stored] = await tasks.forIncident(INC);
    expect([stored!.objective, stored!.evidence_refs]).toEqual([OBJECTIVE, EVIDENCE]);

    await rt.tickTasks();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.objective).toBe(OBJECTIVE);
    expect(seen[0]!.evidence_refs).toEqual(EVIDENCE);
    const [done] = await tasks.forIncident(INC);
    expect(done!.status).toBe("COMPLETED");
    expect(done!.result!.assumptions).toEqual([]);
  });

  it("carries the plan step's objective and evidence from an operator turn into the dispatched task", async () => {
    const usage = { model: "scripted", tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 };
    const view: IncidentView = {
      severity: "CRITICAL", project_id: "proj-1", package_id: "pkg-1", po_line_id: "pol-1", subject_id: "pol-1",
      pins: { plan_rev: "plan-r1", schedule_rev: "s1" }, recent_events: [],
    };
    const invoker: NonNullable<OperatorDeciderOptions["invoker"]> = async () => ({
      result: {
        action_kind: "HOLD", reason: "check compliance", next_action: "Await S3", next_review_hours: 2,
        parallel_specialists: ["S3_COMPLIANCE"], proposed_actions: [], replan_reason: "Compliance check",
        replan_steps: [{
          step_id: "s3", seq: 1, kind: "SPECIALIST_CALL", title: "Check submittal (S3)", specialist: "S3_COMPLIANCE",
          depends_on: [], status: "PENDING", rationale: "Head requirement", evidence_refs: EVIDENCE,
        }],
      } as never,
      usage,
    });
    const clock = new VirtualClock(T0);
    const tasks = new MemoryTaskQueue();
    const revisions = new MemoryGatewayStore(() => clock.now());
    await revisions.setRevisions("pol-1", { ...view.pins });
    const incidents = new MemoryIncidentQueue(undefined, tasks, revisions);
    incidents.put(incident());
    const seen: TaskRecord[] = [];
    const registry = capturing(seen);
    const decide = operatorDecider({
      operator: { invoker }, clock, world: { view: async () => view }, registry, tasks,
      receipts: new MemoryReceiptReader(new MemoryGatewayStore()), incidents,
    });
    const rt = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "w1", incidents, tasks, outbox: NO_OUTBOX, receipts: new MemoryReceiptReader(new MemoryGatewayStore()),
      audit: new MemoryAuditLog(), decide, runTask: specialistRunner(registry),
    });
    await rt.tickIncidents();
    await rt.tickTasks();
    expect(seen.map((t) => [t.objective, t.evidence_refs])).toEqual([["Check submittal (S3): Head requirement", EVIDENCE]]);
  });

  it("runs a task stored without objective or evidence and names both gaps in the result", async () => {
    const seen: TaskRecord[] = [];
    const result = await specialistRunner(capturing(seen))(task());
    expect([seen[0]!.objective, seen[0]!.evidence_refs]).toEqual([null, null]);
    expect(result.status).toBe("OK");
    expect(result.assumptions).toEqual(taskBriefGaps({ objective: null, evidence_refs: null }));
    expect(result.assumptions).toHaveLength(2);
  });

  it("treats a stored empty evidence list as the operator naming none, not as a gap", async () => {
    const result = await specialistRunner(capturing([]))(task({ objective: OBJECTIVE, evidence_refs: [] }));
    expect(result.assumptions).toEqual([]);
    const noObjective = await specialistRunner(capturing([]))(task({ evidence_refs: [] }));
    expect(noObjective.assumptions).toEqual(["Task had no stored objective; the specialist ran on its input alone"]);
  });

  it("refuses a malformed stored brief instead of running on it", async () => {
    await expect(specialistRunner(capturing([]))(task({ objective: "  ", evidence_refs: EVIDENCE }))).rejects.toThrow("malformed stored brief");
    await expect(specialistRunner(capturing([]))(task({ objective: OBJECTIVE, evidence_refs: [""] }))).rejects.toThrow("malformed stored brief");
  });

  it("gives S3 the operator's evidence alongside its input's own refs", async () => {
    const loaded: string[][] = [];
    const registry = liveSpecialists({
      now: () => new Date(T0),
      compliance: { load: async (input: { evidence_refs?: readonly string[] }) => { loaded.push([...(input.evidence_refs ?? [])]); return null; } } as never,
    });
    await specialistRunner(registry)(task({
      input: { requirement_set_id: "rs-1", product_config_id: "pc-1", evidence_refs: ["doc:own"] },
      objective: OBJECTIVE,
      evidence_refs: [...EVIDENCE, "doc:own"],
    }));
    expect(loaded).toEqual([["doc:own", ...EVIDENCE]]);
  });
});

describe("planBrief", () => {
  const step = (over: Record<string, unknown>) => ({
    step_id: "s", seq: 1, kind: "SPECIALIST_CALL", title: "T", specialist: "S3_COMPLIANCE", depends_on: [], status: "PENDING",
    rationale: "R", evidence_refs: [], ...over,
  }) as never;

  it("uses the open step for the specialist, falling back to its latest step", () => {
    const plan = { steps: [step({ step_id: "a", status: "COMPLETED", title: "Old" }), step({ step_id: "b", title: "Open", evidence_refs: ["e1", "e1"] })] };
    expect(planBrief(plan, "S3_COMPLIANCE")).toEqual({ objective: "Open: R", evidence_refs: ["e1"] });
    expect(planBrief({ steps: [step({ status: "COMPLETED", title: "Done" })] }, "S3_COMPLIANCE").objective).toBe("Done: R");
  });

  it("returns nulls when the plan has no step for the specialist", () => {
    expect(planBrief(null, "S3_COMPLIANCE")).toEqual({ objective: null, evidence_refs: null });
    expect(planBrief({ steps: [step({ specialist: "S1_DELIVERY_RISK" })] }, "S3_COMPLIANCE")).toEqual({ objective: null, evidence_refs: null });
  });
});
