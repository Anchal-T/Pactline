import { describe, expect, it, vi } from "vitest";
import type { IncidentId, SpecialistResult, StatePin, TaskId } from "@pactline/domain";
import { ExecutionGateway, MemoryGatewayStore, SandboxExternalAdapter, type ActionReceipt, type ExternalAdapter, type FaultConfig } from "@pactline/execution-gateway";
import { IncidentStateMachine } from "@pactline/domain";
import { IncidentRuntime, MemoryEventStore, VirtualClock, type SchedulerPolicy } from "./incident-runtime.js";
import { MemoryAuditLog, MemoryIncidentQueue, MemoryReceiptReader, MemoryTaskQueue, type ApprovalFlags } from "./memory-stores.js";
import type { Decider, IncidentRecord, Outbox, ProposedAction, SpecialistRunner, TaskRecord } from "./ports.js";

const T0 = "2026-12-14T09:00:00Z";
const HOUR = 3_600_000;
const LEASE_MS = 60_000;
const VENDOR = "expedite@vendor.example";
const INC = "inc-0001" as IncidentId;

const incident = (over: Partial<IncidentRecord> = {}): IncidentRecord => ({
  id: INC,
  status: "EXECUTING",
  owner: "operator",
  next_action: "Monitor vendor commitment",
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

const task = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: "task-1" as TaskId,
  incident_id: INC,
  specialist: "INVESTIGATION",
  input: { po_line: "pol-pump-001" },
  pin: { config_rev: "cfg-1" },
  status: "QUEUED",
  attempts: 0,
  available_at: new Date(T0),
  result: null,
  error: null,
  ...over,
});

const answer = (pin: StatePin, status = "OK") => ({ status, input_versions: pin }) as unknown as SpecialistResult;

const followUp: ProposedAction = {
  action_type: "send_vendor_email",
  actor: "operator",
  reason: "No response on revised ship date",
  arguments: { po_line: "pol-pump-001" },
  recipient: VENDOR,
  template_id: "supplier-follow-up-v1",
};

const chase: Decider = async (_i, now) => ({ kind: "FOLLOW_UP", action: followUp, next_review_at: new Date(now.getTime() + 48 * HOUR) });

/** One world (incidents, tasks, receipts, the external system) shared by any number of workers. */
function world(
  opts: { decide?: Decider; runTask?: SpecialistRunner; policy?: Partial<SchedulerPolicy>; faults?: FaultConfig; currentPin?: (t: TaskRecord) => StatePin; approvals?: (i: IncidentRecord, now: Date) => ApprovalFlags } = {},
) {
  const clock = new VirtualClock(T0);
  const gatewayStore = new MemoryGatewayStore(() => clock.now());
  const sandbox = new SandboxExternalAdapter(opts.faults);
  const incidents = new MemoryIncidentQueue(opts.approvals);
  const tasks = new MemoryTaskQueue(opts.currentPin);
  const audit = new MemoryAuditLog();
  const gateway = (adapter: ExternalAdapter = sandbox): Outbox =>
    new ExecutionGateway({ store: gatewayStore, adapter, clock: () => clock.now(), policy: { allowedRecipients: [VENDOR], leaseDurationSeconds: LEASE_MS / 1000 } });
  const worker = (workerId: string, outbox: Outbox = gateway(), decide: Decider = opts.decide ?? chase) =>
    new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId,
      incidents,
      tasks,
      outbox,
      receipts: new MemoryReceiptReader(gatewayStore),
      audit,
      decide,
      runTask: opts.runTask ?? (async (t) => answer(t.pin)),
      policy: { leaseMs: LEASE_MS, ...opts.policy },
    });
  const receipts = () => [...gatewayStore.receipts.values()];
  return { clock, sandbox, incidents, tasks, audit, gateway, worker, receipts };
}

/** Performs the external write, then never returns: the process died before it could record CONFIRMED. */
const dyingAfterWrite = (inner: ExternalAdapter): ExternalAdapter => ({
  execute: async (r: ActionReceipt) => {
    await inner.execute(r);
    return new Promise(() => {});
  },
  reconcile: (key) => inner.reconcile(key),
});

describe("tickOutbox crash recovery", () => {
  it("reconciles a write stranded by a crash and never sends it twice", async () => {
    const w = world();
    w.incidents.put(incident());
    const w1 = w.worker("w1", w.gateway(dyingAfterWrite(w.sandbox)));
    await w1.tickIncidents();
    void w1.tickOutbox();
    await vi.waitFor(() => expect(w.sandbox.getOperationCount()).toBe(1));
    expect(w.receipts()[0]?.status).toBe("DISPATCHING");

    const w2 = w.worker("w2");
    await w2.tickOutbox();
    expect(w.receipts()[0]?.status).toBe("DISPATCHING");

    w.clock.advance(LEASE_MS + 1);
    await w2.tickOutbox();
    const [receipt] = w.receipts();
    expect(receipt?.status).toBe("CONFIRMED");
    expect(receipt?.external_id).toBe(w.sandbox.getOperation(receipt!.idempotency_key)?.external_id);
    expect(w.sandbox.getOperationCount()).toBe(1);
  });

  it("marks a write UNCERTAIN when external state cannot be verified, then escalates the incident", async () => {
    const decide = vi.fn(chase);
    const w = world({ decide, faults: { uncertain: true, reconcileFails: true } });
    w.incidents.put(incident());
    const rt = w.worker("w1");
    await rt.tickIncidents();
    await rt.tickOutbox();
    expect(w.receipts()[0]?.status).toBe("UNCERTAIN");

    w.clock.advance(48 * HOUR);
    await rt.tickOutbox();
    await rt.tickIncidents();
    expect(w.incidents.get(INC)).toMatchObject({ status: "ESCALATED", owner: "PROCUREMENT_MANAGER", blocker: expect.stringContaining("UNCERTAIN") });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(w.sandbox.getOperationCount()).toBe(0);
  });
});

/** An outbox for a process that dies during enqueue: `after` decides whether the receipt was written first. */
const dyingOnEnqueue = (inner: Outbox, after: boolean): Outbox => ({
  authorize: (p) => inner.authorize(p),
  enqueue: async (p) => {
    if (after) await inner.enqueue(p);
    return new Promise(() => {});
  },
  tickOutbox: (n) => inner.tickOutbox(n),
});

describe("action handoff outbox", () => {
  it.each([
    ["before enqueue", false],
    ["after enqueue, before the handoff stamp", true],
  ])("recovers actions committed by a worker that crashed %s, writing once", async (_when, receiptWritten) => {
    const w = world();
    w.incidents.put(incident());
    void w.worker("w1", dyingOnEnqueue(w.gateway(), receiptWritten)).tickIncidents();
    await vi.waitFor(() => expect(w.incidents.get(INC)?.follow_ups).toBe(1));
    expect(w.receipts()).toHaveLength(receiptWritten ? 1 : 0);
    expect(await w.incidents.pendingActions(10)).toHaveLength(1);

    const w2 = w.worker("w2");
    expect(await w2.tickIncidents()).toBe(0);
    await w2.tickOutbox();
    expect(w.receipts().map((r) => [r.action_id, r.status])).toEqual([[`${INC}:v2:follow-up:1`, "CONFIRMED"]]);
    expect(w.sandbox.getOperationCount()).toBe(1);
    expect(await w.incidents.pendingActions(10)).toHaveLength(0);
  });

  it("keeps one receipt when the same actions are drained twice", async () => {
    const w = world();
    w.incidents.put(incident());
    void w.worker("w1", dyingOnEnqueue(w.gateway(), false)).tickIncidents();
    await vi.waitFor(() => expect(w.incidents.get(INC)?.follow_ups).toBe(1));

    const [action] = await w.incidents.pendingActions(10);
    await Promise.all([w.worker("w2").tickIncidents(), w.worker("w3").tickIncidents()]);
    await w.gateway().enqueue(action!);
    await w.worker("w2").tickOutbox();
    await w.worker("w2").tickIncidents();
    expect(w.receipts()).toHaveLength(1);
    expect(w.sandbox.getOperationCount()).toBe(1);
    expect(w.audit.entries).toEqual([]);
  });

  it("gives a follow-up after a status change its own action, so it is still sent", async () => {
    const script: Decider[] = [
      chase,
      async (_i, now) => ({ kind: "TRANSITION", request: { to: "MITIGATED", actor: "operator", reason: "Vendor confirmed revised date", owner: "operator", next_action: "Monitor revised ship date", next_review_at: new Date(now.getTime() + 48 * HOUR) } }),
      chase,
    ];
    const w = world({ decide: (i, now) => script.shift()!(i, now) });
    w.incidents.put(incident());
    const rt = w.worker("w1");
    for (let i = 0; i < 3; i++) {
      await rt.tickIncidents();
      await rt.tickOutbox();
      w.clock.advance(48 * HOUR);
    }
    expect(w.incidents.get(INC)).toMatchObject({ status: "MITIGATED", follow_ups: 1 });
    expect(w.receipts().map((r) => [r.action_id, r.status])).toEqual([
      [`${INC}:v2:follow-up:1`, "CONFIRMED"],
      [`${INC}:v4:follow-up:1`, "CONFIRMED"],
    ]);
    expect(w.sandbox.getOperationCount()).toBe(2);
    expect(w.audit.entries).toEqual([]);
  });

  it("escalates an incident whose committed action the gateway refuses at handoff", async () => {
    const decide = vi.fn(chase);
    const w = world({ decide });
    w.incidents.put(incident());
    void w.worker("w1", dyingOnEnqueue(w.gateway(), false)).tickIncidents();
    await vi.waitFor(() => expect(w.incidents.get(INC)?.follow_ups).toBe(1));
    for (let i = 0; i < 10; i++) expect((await w.gateway().enqueue({ ...followUp, action_id: `other-${i}`, incident_id: null })).authorized).toBe(true);

    await w.worker("w2").tickIncidents();
    const escalated = w.incidents.get(INC)!;
    expect(escalated).toMatchObject({ status: "ESCALATED", owner: "PROCUREMENT_MANAGER", blocker: expect.stringMatching(/refused at handoff: Rate limit/) });
    expect(escalated.next_review_at).toEqual(new Date(w.clock.now().getTime() + 4 * HOUR));
    expect(IncidentStateMachine.validateInvariant8(escalated)).toBeNull();
    expect(w.receipts().filter((r) => r.incident_id === INC)).toEqual([]);
    expect(w.audit.entries.map((e) => e.kind)).toEqual(["ACTION_REJECTED", "ESCALATED"]);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("records nothing for handoff when the commit loses its lease", async () => {
    const q = new MemoryIncidentQueue();
    q.put(incident());
    const [lease] = await q.claimDue("w1", new Date(T0), LEASE_MS, 1);
    q.put(incident({ next_action: "Human edit" }));
    const action = { ...followUp, action_id: `${INC}:follow-up:1`, incident_id: INC };
    expect(await q.commit(lease!, new Date(T0), incident({ follow_ups: 1 }), [action])).toBe("LEASE_LOST");
    expect(await q.pendingActions(10)).toEqual([]);
  });
});

/** An outbox that refuses the first `n` handoffs, as a gateway outage would. */
const refusing = (inner: Outbox, n: number): Outbox => ({
  authorize: (p) => inner.authorize(p),
  enqueue: async (p) => (n-- > 0 ? { authorized: false, error: "Vendor portal down" } : inner.enqueue(p)),
  tickOutbox: (k) => inner.tickOutbox(k),
});

describe("issue acknowledgement", () => {
  /** A human takes the escalated incident back into planning. */
  const resume = (w: ReturnType<typeof world>) =>
    w.incidents.put({ ...w.incidents.get(INC)!, status: "PLANNING", owner: "buyer-1", blocker: null, next_action: "Re-plan supply", next_review_at: w.clock.now() });

  it("keeps escalating on a refused handoff until a human acknowledges it, and escalates on a new one", async () => {
    const decide = vi.fn(chase);
    const w = world({ decide });
    w.incidents.put(incident());
    const outage = w.worker("w1", refusing(w.gateway(), 1));
    await outage.tickIncidents();
    await outage.tickIncidents();
    expect(w.incidents.get(INC)).toMatchObject({ status: "ESCALATED", owner: "PROCUREMENT_MANAGER", blocker: expect.stringContaining("Vendor portal down") });

    const rt = w.worker("w2");
    resume(w);
    await rt.tickIncidents();
    expect(w.incidents.get(INC)).toMatchObject({ status: "PLANNING", owner: "PROCUREMENT_MANAGER", blocker: expect.stringContaining("refused at handoff") });
    expect(decide).toHaveBeenCalledTimes(1);

    const [refused] = await w.incidents.refusedActions(INC);
    resume(w);
    await rt.acknowledgeIssues(INC, [refused!.action_id], "pm-1");
    await rt.tickIncidents();
    await rt.tickOutbox();
    expect(decide).toHaveBeenCalledTimes(2);
    expect(w.incidents.get(INC)).toMatchObject({ status: "PLANNING", owner: "buyer-1", blocker: null, follow_ups: 1 });
    expect(w.receipts().map((r) => r.status)).toEqual(["CONFIRMED"]);
    expect(w.audit.entries.filter((e) => e.kind === "ISSUE_ACKNOWLEDGED")).toEqual([expect.objectContaining({ subject_id: INC, detail: `pm-1 acknowledged ${refused!.action_id}` })]);

    w.clock.advance(48 * HOUR);
    const second = w.worker("w3", refusing(w.gateway(), 1));
    await second.tickIncidents();
    await second.tickIncidents();
    expect(decide).toHaveBeenCalledTimes(3);
    expect(w.incidents.get(INC)).toMatchObject({ owner: "PROCUREMENT_MANAGER", blocker: expect.stringContaining("refused at handoff") });
  });

  it("rejects keys that are not issues of the incident and records nothing", async () => {
    const w = world();
    w.incidents.put(incident());
    const rt = w.worker("w1", refusing(w.gateway(), 1));
    await rt.tickIncidents();
    const [refused] = await w.incidents.refusedActions(INC);
    await expect(rt.acknowledgeIssues(INC, [refused!.action_id, "not-an-issue"], "pm-1")).rejects.toThrow(/not-an-issue/);
    await expect(rt.acknowledgeIssues("inc-other" as IncidentId, [refused!.action_id], "pm-1")).rejects.toThrow(/Not issues/);
    expect(await w.incidents.acknowledgedIssues(INC)).toEqual([]);
    expect(w.audit.entries.map((e) => e.kind)).toEqual(["ACTION_REJECTED"]);
  });

  it("lets work resume after a human acknowledges an UNCERTAIN receipt", async () => {
    const decide = vi.fn<Decider>(async (i, now) => (i.status === "EXECUTING" ? chase(i, now) : { kind: "HOLD", next_review_at: new Date(now.getTime() + HOUR), next_action: "Source alternate pump" }));
    const w = world({ decide, faults: { uncertain: true, reconcileFails: true } });
    w.incidents.put(incident());
    const rt = w.worker("w1");
    await rt.tickIncidents();
    await rt.tickOutbox();
    w.clock.advance(48 * HOUR);
    await rt.tickIncidents();
    expect(w.incidents.get(INC)?.status).toBe("ESCALATED");

    resume(w);
    await rt.tickIncidents();
    expect(w.incidents.get(INC)).toMatchObject({ owner: "PROCUREMENT_MANAGER", blocker: expect.stringContaining("UNCERTAIN") });
    expect(decide).toHaveBeenCalledTimes(1);

    const [receipt] = w.receipts();
    resume(w);
    await expect(rt.acknowledgeIssues(INC, [receipt!.receipt_id], "pm-1")).rejects.toThrow();
    await rt.acknowledgeIssues(INC, [`${receipt!.receipt_id}:UNCERTAIN`], "pm-1");
    await rt.tickIncidents();
    expect(decide).toHaveBeenCalledTimes(2);
    expect(w.incidents.get(INC)).toMatchObject({ status: "PLANNING", owner: "buyer-1", next_action: "Source alternate pump" });
  });
});

describe("leases", () => {
  it("lets another worker reclaim an expired lease and rejects the stale worker's commit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = vi.fn<Decider>(async (i, now) => (await gate, chase(i, now)));
    const w = world();
    w.incidents.put(incident());

    const stale = w.worker("w1", w.gateway(), slow).tickIncidents();
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    w.clock.advance(LEASE_MS + 1);
    await w.worker("w2", w.gateway(), async (_i, now) => ({ kind: "HOLD", next_review_at: new Date(now.getTime() + HOUR), next_action: "Wait for vendor ASN" })).tickIncidents();

    release();
    await stale;
    expect(w.incidents.get(INC)).toMatchObject({ next_action: "Wait for vendor ASN", follow_ups: 0 });
    expect(w.receipts()).toHaveLength(0);
    expect(w.audit.entries).toEqual([expect.objectContaining({ worker: "w1", kind: "STALE_COMMIT", subject_id: INC })]);
  });

  it("rejects a commit when the row changed under the lease", async () => {
    const q = new MemoryIncidentQueue();
    q.put(incident());
    const [lease] = await q.claimDue("w1", new Date(T0), LEASE_MS, 1);
    q.put(incident({ next_action: "Human edit" }));
    expect(await q.commit(lease!, new Date(T0), incident({ next_action: "Worker decision" }), [])).toBe("LEASE_LOST");
    expect(q.get(INC)?.next_action).toBe("Human edit");
  });

  it("never gives one incident to two concurrent workers", async () => {
    const seen: string[] = [];
    const w = world({ decide: async (i, now) => (seen.push(i.id), { kind: "HOLD", next_review_at: new Date(now.getTime() + HOUR) }) });
    const ids = ["a", "b", "c", "d", "e"].map((s) => `inc-${s}` as IncidentId);
    ids.forEach((id) => w.incidents.put(incident({ id })));

    const claimed = await Promise.all([w.worker("w1").tickIncidents(), w.worker("w2").tickIncidents(), w.worker("w3").tickIncidents()]);
    expect(claimed.reduce((a, b) => a + b, 0)).toBe(5);
    expect([...seen].sort()).toEqual(ids);

    const q = new MemoryIncidentQueue();
    ids.forEach((id) => q.put(incident({ id })));
    const [x, y] = await Promise.all([q.claimDue("x", new Date(T0), LEASE_MS, 3), q.claimDue("y", new Date(T0), LEASE_MS, 3)]);
    const taken = [...x!, ...y!].map((l) => l.row.id);
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken).toHaveLength(5);
  });
});

describe("approvals at commit", () => {
  const WAIVER_EXPIRES = new Date(new Date(T0).getTime() + 30_000);
  const waiver = (_i: IncidentRecord, now: Date): ApprovalFlags => ({ has_valid_waiver: now < WAIVER_EXPIRES, has_valid_approval: now < WAIVER_EXPIRES, approval_expired: now >= WAIVER_EXPIRES });
  const close = (think: number, clock: () => VirtualClock): Decider => async () => {
    clock().advance(think);
    return { kind: "TRANSITION", request: { to: "CLOSED", actor: "operator", reason: "Waiver accepted" } };
  };

  it.each([
    ["refuses closure when the waiver expires between claim and commit", 40_000, "VERIFYING"],
    ["closes on a waiver still valid at commit", 1_000, "CLOSED"],
  ])("%s", async (_name, think, status) => {
    let w!: ReturnType<typeof world>;
    w = world({ approvals: waiver, decide: close(think, () => w.clock) });
    w.incidents.put(incident({ status: "VERIFYING", has_schedule_disposition: true }));
    await w.worker("w1").tickIncidents();
    expect(w.incidents.get(INC)?.status).toBe(status);
    if (status === "VERIFYING") {
      expect(w.incidents.get(INC)).toMatchObject({ failures: 1, owner: "operator" });
      expect(w.audit.entries).toEqual([expect.objectContaining({ kind: "DECISION_REJECTED", detail: expect.stringContaining("no longer valid at commit") })]);
    }
  });
});

describe("batches", () => {
  const SLOW = 40_000;

  it("leases each task only when it runs, so slow specialists keep their leases", async () => {
    let w!: ReturnType<typeof world>;
    w = world({ runTask: async (t) => (w.clock.advance(SLOW), answer(t.pin)) });
    const ids = ["task-1", "task-2", "task-3"];
    ids.forEach((id) => w.tasks.put(task({ id: id as TaskId })));
    expect(await w.worker("w1").tickTasks()).toBe(3);
    expect(ids.map((id) => w.tasks.get(id))).toEqual(ids.map(() => expect.objectContaining({ status: "COMPLETED", attempts: 1 })));
    expect(w.audit.entries).toEqual([]);
  });

  it("leases each incident only when it is reviewed, so a slow decider keeps the later leases", async () => {
    let w!: ReturnType<typeof world>;
    w = world({ decide: async (_i, now) => (w.clock.advance(SLOW), { kind: "HOLD", next_review_at: new Date(now.getTime() + 48 * HOUR), next_action: "Wait for vendor ASN" }) });
    const ids = ["inc-a", "inc-b", "inc-c"].map((s) => s as IncidentId);
    ids.forEach((id) => w.incidents.put(incident({ id })));
    expect(await w.worker("w1").tickIncidents()).toBe(3);
    expect(ids.map((id) => w.incidents.get(id)?.next_action)).toEqual(ids.map(() => "Wait for vendor ASN"));
    expect(w.audit.entries).toEqual([]);
  });
});

describe("bounded retries", () => {
  it("retries a failing review after a delay, then escalates", async () => {
    const w = world({ decide: async () => Promise.reject(new Error("model timeout")), policy: { maxReviewFailures: 3, retryDelayMs: 5 * 60_000 } });
    w.incidents.put(incident());
    const rt = w.worker("w1");
    for (let i = 0; i < 3; i++) {
      await rt.tickIncidents();
      w.clock.advance(5 * 60_000);
    }
    expect(w.incidents.get(INC)).toMatchObject({ status: "ESCALATED", owner: "PROCUREMENT_MANAGER", failures: 0, blocker: expect.stringContaining("model timeout") });
    expect(w.audit.entries.map((e) => e.kind)).toEqual(["DECISION_REJECTED", "DECISION_REJECTED", "ESCALATED"]);
  });

  it("treats a decision the state machine rejects as a failed review", async () => {
    const w = world({ decide: async () => ({ kind: "TRANSITION", request: { to: "CLOSED", actor: "operator", reason: "vendor says shipped" } }) });
    w.incidents.put(incident({ status: "VERIFYING" }));
    await w.worker("w1").tickIncidents();
    expect(w.incidents.get(INC)).toMatchObject({ status: "VERIFYING", failures: 1 });
    expect(w.audit.entries[0]?.detail).toContain("accepted_qty");
  });

  it("rejects a decision that schedules the next review now, so one tick never reviews an incident twice", async () => {
    let calls = 0;
    const w = world({
      decide: async () => {
        calls++;
        return { kind: "HOLD", next_review_at: w.clock.now() };
      },
    });
    w.incidents.put(incident());
    await w.worker("w1").tickIncidents();
    expect(calls).toBe(1);
    expect(w.incidents.get(INC)).toMatchObject({ failures: 1 });
    expect(w.incidents.get(INC)!.next_review_at!.getTime()).toBeGreaterThan(w.clock.now().getTime());
    expect(w.audit.entries[0]?.detail).toContain("next review must be after");
  });

  it("fails an outbox action after its retry budget and escalates the incident", async () => {
    const w = world({ faults: { uncertain: true } });
    w.incidents.put(incident());
    const rt = w.worker("w1");
    await rt.tickIncidents();
    for (let i = 0; i < 5; i++) {
      await rt.tickOutbox();
      w.clock.advance(LEASE_MS + 1);
    }
    expect(w.receipts()[0]).toMatchObject({ status: "FAILED", error: "Max retries exceeded" });
    w.clock.advance(48 * HOUR);
    await rt.tickIncidents();
    expect(w.incidents.get(INC)).toMatchObject({ status: "ESCALATED", blocker: expect.stringContaining("FAILED") });
  });

  it("re-queues a failing task, then fails it once attempts are spent", async () => {
    const runTask = vi.fn<SpecialistRunner>(async () => Promise.reject(new Error("rate limited")));
    const w = world({ runTask, policy: { maxTaskAttempts: 2, retryDelayMs: 1000 } });
    w.tasks.put(task());
    const rt = w.worker("w1");
    await rt.tickTasks();
    expect(w.tasks.get("task-1")).toMatchObject({ status: "QUEUED", attempts: 1 });
    expect(await rt.tickTasks()).toBe(0);
    w.clock.advance(1000);
    await rt.tickTasks();
    expect(w.tasks.get("task-1")).toMatchObject({ status: "FAILED", attempts: 2 });
    expect(runTask).toHaveBeenCalledTimes(2);
  });

  it("fails a task whose workers keep dying instead of running it again", async () => {
    const runTask = vi.fn<SpecialistRunner>(async (t) => answer(t.pin));
    const w = world({ runTask, policy: { maxTaskAttempts: 2 } });
    w.tasks.put(task({ status: "RUNNING", attempts: 2 }));
    await w.worker("w1").tickTasks();
    expect(w.tasks.get("task-1")?.status).toBe("FAILED");
    expect(runTask).not.toHaveBeenCalled();
  });
});

describe("tickTasks version pins", () => {
  it("completes a task whose pin is still current", async () => {
    const w = world();
    w.tasks.put(task());
    await w.worker("w1").tickTasks();
    expect(w.tasks.get("task-1")).toMatchObject({ status: "COMPLETED", result: answer({ config_rev: "cfg-1" }) });
  });

  it("keeps a result computed against drifted revisions for audit only", async () => {
    const w = world({ currentPin: () => ({ config_rev: "cfg-2" }) });
    w.tasks.put(task());
    await w.worker("w1").tickTasks();
    expect(w.tasks.get("task-1")?.status).toBe("STALE");
    expect(w.audit.entries.map((e) => e.kind)).toEqual(["STALE_TASK_RESULT"]);
  });

  it("marks STALE a result the specialist answered against other revisions", async () => {
    const w = world({ runTask: async () => answer({ config_rev: "cfg-0" }) });
    w.tasks.put(task());
    await w.worker("w1").tickTasks();
    expect(w.tasks.get("task-1")?.status).toBe("STALE");
  });

  it("discards a result whose lease expired while the specialist ran", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runTask = vi.fn<SpecialistRunner>(async (t) => (await gate, answer(t.pin)));
    const w = world({ runTask });
    w.tasks.put(task());
    const stale = w.worker("w1").tickTasks();
    await vi.waitFor(() => expect(runTask).toHaveBeenCalled());
    w.clock.advance(LEASE_MS + 1);
    release();
    await stale;
    expect(w.tasks.get("task-1")?.status).toBe("RUNNING");
    expect(w.audit.entries).toEqual([expect.objectContaining({ kind: "STALE_COMMIT", subject_id: "task-1" })]);
  });
});

describe("supplier silence timer", () => {
  it("sends a bounded number of follow-ups on the review timer, then escalates", async () => {
    const w = world({ policy: { maxFollowUps: 2 } });
    w.incidents.put(incident());
    const rt = w.worker("w1");
    const tick = async () => (await rt.tickIncidents(), await rt.tickOutbox());

    await tick();
    expect(w.sandbox.getOperationCount()).toBe(1);
    w.clock.advance(HOUR);
    expect(await rt.tickIncidents()).toBe(0);

    w.clock.advance(47 * HOUR);
    await tick();
    expect(w.sandbox.getOperationCount()).toBe(2);

    w.clock.advance(48 * HOUR);
    await tick();
    expect(w.sandbox.getOperationCount()).toBe(2);
    expect(w.incidents.get(INC)).toMatchObject({ status: "ESCALATED", owner: "PROCUREMENT_MANAGER", blocker: "Supplier silent after 2 follow-ups" });
    expect(w.receipts().map((r) => [r.action_id, r.status])).toEqual([
      [`${INC}:v2:follow-up:1`, "CONFIRMED"],
      [`${INC}:v3:follow-up:2`, "CONFIRMED"],
    ]);
  });
});
