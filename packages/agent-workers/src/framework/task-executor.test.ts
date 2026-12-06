// ANC-90: the objective and evidence_refs stored with a task reach the worker unchanged; a task without them still
// runs and its update names the gap.
import { describe, expect, it } from "vitest";
import { AgentWorker, type AgentTask, type TaskRecord, type TaskStatus } from "./agent-runner.js";
import { TaskExecutor, type TaskStore } from "./task-executor.js";

const clock = { now: () => new Date("2026-12-14T09:00:00Z") };

class RecordingWorker extends AgentWorker<unknown, { ok: true }> {
  readonly seen: AgentTask<unknown>[] = [];
  protected async run(task: AgentTask<unknown>) {
    this.seen.push(task);
    return { output: { ok: true as const }, model_usage: [] };
  }
}

function store(records: TaskRecord[]) {
  const updates: Array<{ id: string; status: TaskStatus; updates: Parameters<TaskStore["updateTask"]>[2] }> = [];
  const s: TaskStore = {
    fetchPendingTasks: async () => records,
    getTask: async (id) => records.find((r) => r.task_id === id) ?? null,
    updateTask: async (id, status, u) => { updates.push({ id, status, updates: u }); },
    checkStateDrift: async () => false,
  };
  return { s, updates };
}

const record = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  task_id: "task-1",
  incident_id: "inc-1",
  role: "COMPLIANCE_EXTRACTION",
  status: "PENDING",
  input: { requirement_set_id: "rs-1" },
  state_pin: { requirement_rev: 1 },
  created_at: "2026-12-14T08:00:00Z",
  started_at: null,
  completed_at: null,
  output: null,
  model_usage: [],
  error: null,
  ...over,
});

describe("TaskExecutor task brief", () => {
  it("hands the stored objective and evidence_refs to the worker unchanged", async () => {
    const worker = new RecordingWorker({ model: "none" }, clock);
    const { s, updates } = store([record({ objective: "Check the submittal head", evidence_refs: ["doc:sub-b", "doc:spec"] })]);
    await new TaskExecutor(s, clock).tickTasks(new Map([["COMPLIANCE_EXTRACTION", worker]]));
    expect(worker.seen.map((t) => [t.objective, t.evidence_refs])).toEqual([["Check the submittal head", ["doc:sub-b", "doc:spec"]]]);
    expect(updates.at(-1)).toMatchObject({ status: "COMPLETED" });
    expect(updates.at(-1)!.updates.gaps).toBeUndefined();
  });

  it("runs a task with no stored objective or evidence and records the gap instead of a default", async () => {
    const worker = new RecordingWorker({ model: "none" }, clock);
    const { s, updates } = store([record()]);
    await new TaskExecutor(s, clock).tickTasks(new Map([["COMPLIANCE_EXTRACTION", worker]]));
    expect(worker.seen.map((t) => [t.objective, t.evidence_refs])).toEqual([[null, null]]);
    expect(updates.at(-1)).toMatchObject({ status: "COMPLETED" });
    expect(updates.at(-1)!.updates.gaps).toHaveLength(2);
  });
});
