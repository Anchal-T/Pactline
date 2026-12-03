import { IncidentStateMachine, type IncidentId, type StatePin } from "@pactline/domain";
import type { ActionProposal, ActionReceipt, MemoryGatewayStore } from "@pactline/execution-gateway";
import {
  type AuditEntry,
  type AuditSink,
  type CommitOutcome,
  type DecisionRecord,
  type DecisionRecordKind,
  type Handoff,
  type IncidentQueue,
  type IncidentRecord,
  type Lease,
  type LeaseToken,
  pinsMatch,
  type PlanRevisionStore,
  type ReceiptReader,
  type RefusedAction,
  type TaskOutcome,
  type TaskQueue,
  type TaskRecord,
  type TaskStatus,
} from "./ports.js";

interface Row<T> {
  value: T;
  version: number;
  lease: { token: LeaseToken; owner: string; expires_at: Date } | null;
}

/**
 * Rows with a lease and a version, enforcing the claim and commit contract in ./ports.ts. Atomic because nothing
 * awaits between a check and its write, which is what the single Postgres statement gives the real store.
 */
export class MemoryLeaseTable<T extends { id: string }> {
  private readonly rows = new Map<string, Row<T>>();
  private seq = 0;

  /** Any write outside a lease bumps the version, so a holder that read the old row cannot commit over it. */
  put(value: T): void {
    const row = this.rows.get(value.id);
    this.rows.set(value.id, { value: structuredClone(value), version: (row?.version ?? 0) + 1, lease: row?.lease ?? null });
  }

  get(id: string): T | undefined {
    const row = this.rows.get(id);
    return row && structuredClone(row.value);
  }

  all(): T[] {
    return [...this.rows.values()].map((r) => structuredClone(r.value));
  }

  claim(owner: string, now: Date, leaseMs: number, limit: number, due: (v: T) => boolean, order: (a: T, b: T) => number, onClaim: (v: T) => T = (v) => v): Lease<T>[] {
    const free = [...this.rows.values()].filter((r) => (!r.lease || r.lease.expires_at <= now) && due(r.value));
    return free
      .sort((a, b) => order(a.value, b.value))
      .slice(0, limit)
      .map((r) => {
        r.value = onClaim(r.value);
        r.lease = { token: `lease-${++this.seq}` as LeaseToken, owner, expires_at: new Date(now.getTime() + leaseMs) };
        return { row: structuredClone(r.value), token: r.lease.token, owner, expires_at: r.lease.expires_at, version: r.version };
      });
  }

  holds(lease: Lease<T>, now: Date): boolean {
    const row = this.rows.get(lease.row.id);
    return !!row?.lease && row.lease.token === lease.token && row.lease.expires_at > now && row.version === lease.version;
  }

  commit(lease: Lease<T>, now: Date, next: T): CommitOutcome {
    if (!this.holds(lease, now)) return "LEASE_LOST";
    this.rows.set(lease.row.id, { value: structuredClone(next), version: lease.version + 1, lease: null });
    return "COMMITTED";
  }
}

interface ActionRow {
  action: ActionProposal;
  handoff: (Handoff & { at: Date }) | null;
}

/** Approval-derived incident flags, which the Postgres store computes from the approvals table at a given time. */
export type ApprovalFlags = Pick<IncidentRecord, "has_valid_waiver" | "has_valid_approval" | "approval_expired">;

export class MemoryIncidentQueue implements IncidentQueue {
  private readonly table = new MemoryLeaseTable<IncidentRecord>();
  /** The proposals table: insertion order is recording order, and a repeated action_id is ignored. */
  readonly actions = new Map<string, ActionRow>();
  /** incident_decision_records, in insertion order: record id -> incident id and record. */
  readonly records = new Map<string, { incident_id: IncidentId; record: DecisionRecord }>();
  /** incident_issue_acks: incident id -> issue key -> who acknowledged it and when. */
  private readonly acks = new Map<string, Map<string, { by: string; at: Date }>>();

  /**
   * `approvals` stands in for the approvals table; without it the flags stored on the record are used as-is.
   * `tasks` is the specialist_tasks table a commit queues dispatched tasks into; a commit with tasks needs it.
   * `revisions` holds subject revisions (MemoryGatewayStore); a commit with a plan record needs it.
   */
  constructor(
    private readonly approvals?: (incident: IncidentRecord, now: Date) => ApprovalFlags,
    private readonly tasks?: MemoryTaskQueue,
    private readonly revisions?: PlanRevisionStore,
  ) {}

  put(incident: IncidentRecord): void {
    this.assertInvariant8(incident);
    this.table.put(incident);
  }

  /** Event id -> the incident it opened or woke. */
  readonly causes = new Map<string, IncidentId>();

  /**
   * Opens `incident` if its id is new, or makes the open incident with that id due now (bumping its version, so a
   * review in flight cannot commit over the news). A closed incident is left alone. An event that already opened or
   * woke an incident is HANDLED, so a replayed trigger cannot act twice.
   */
  async openOrWake(incident: IncidentRecord, now: Date, cause: string): Promise<"OPENED" | "WOKEN" | "CLOSED" | "HANDLED"> {
    if (this.causes.has(cause)) return "HANDLED";
    const current = this.table.get(incident.id);
    if (current?.status === "CLOSED") return "CLOSED";
    this.causes.set(cause, incident.id);
    if (!current) {
      this.put(incident);
      return "OPENED";
    }
    this.table.put({ ...current, next_review_at: now });
    return "WOKEN";
  }

  get(id: IncidentId): IncidentRecord | undefined {
    return this.table.get(id);
  }

  async claimDue(owner: string, now: Date, leaseMs: number, limit: number): Promise<Lease<IncidentRecord>[]> {
    return this.table.claim(
      owner,
      now,
      leaseMs,
      limit,
      (i) => i.status !== "CLOSED" && i.next_review_at !== null && i.next_review_at <= now,
      (a, b) => a.next_review_at!.getTime() - b.next_review_at!.getTime(),
      (i) => this.withApprovals(i, now),
    );
  }

  async commit(
    lease: Lease<IncidentRecord>,
    now: Date,
    next: IncidentRecord,
    actions: readonly ActionProposal[],
    tasks: readonly TaskRecord[] = [],
    records: readonly DecisionRecord[] = [],
  ): Promise<CommitOutcome> {
    this.assertInvariant8(next);
    if (tasks.length > 0 && !this.tasks) throw new Error("MemoryIncidentQueue was built without a task table");
    const plans = records.flatMap((r) => (r.advances_plan_rev ? [r.advances_plan_rev] : []));
    if (plans.length > 0 && !this.revisions) throw new Error("MemoryIncidentQueue was built without a subject revisions store");
    if (this.table.holds(lease, now) && IncidentStateMachine.recheckTransition({ ...this.withApprovals(lease.row, now), version: lease.version }, next)) {
      return "APPROVAL_INVALID";
    }
    const outcome = this.table.commit(lease, now, next);
    if (outcome === "COMMITTED") {
      for (const action of actions) if (!this.actions.has(action.action_id)) this.actions.set(action.action_id, { action: structuredClone(action), handoff: null });
      for (const task of tasks) this.tasks!.insert(task);
      for (const record of records) if (!this.records.has(record.id)) this.records.set(record.id, { incident_id: lease.row.id, record: structuredClone(record) });
      for (const plan of plans) await this.revisions!.advancePlanRevision(plan.subject_id, plan.plan_rev, now);
    }
    return outcome;
  }

  async decisionRecords(incidentId: IncidentId, kind: DecisionRecordKind): Promise<DecisionRecord[]> {
    return [...this.records.values()].filter((r) => r.incident_id === incidentId && r.record.kind === kind).map((r) => structuredClone(r.record));
  }

  async pendingActions(limit: number): Promise<ActionProposal[]> {
    return [...this.actions.values()].filter((r) => !r.handoff).slice(0, limit).map((r) => structuredClone(r.action));
  }

  async markHandedOff(actionId: string, now: Date, handoff: Handoff): Promise<boolean> {
    const row = this.actions.get(actionId);
    if (!row || row.handoff) return false;
    row.handoff = { ...handoff, at: now };
    const incident = handoff.error && row.action.incident_id ? this.table.get(row.action.incident_id) : undefined;
    if (incident && incident.status !== "CLOSED") this.table.put({ ...incident, next_review_at: now });
    return true;
  }

  async refusedActions(incidentId: IncidentId): Promise<RefusedAction[]> {
    return [...this.actions.values()]
      .filter((r) => r.action.incident_id === incidentId && r.handoff?.error)
      .map((r) => ({ action_id: r.action.action_id, action_type: r.action.action_type, error: r.handoff!.error! }));
  }

  async acknowledgeIssues(incidentId: IncidentId, keys: readonly string[], actor: string, now: Date): Promise<void> {
    const acked = this.acks.get(incidentId) ?? new Map<string, { by: string; at: Date }>();
    for (const key of keys) if (!acked.has(key)) acked.set(key, { by: actor, at: now });
    this.acks.set(incidentId, acked);
  }

  async acknowledgedIssues(incidentId: IncidentId): Promise<string[]> {
    return [...(this.acks.get(incidentId)?.keys() ?? [])];
  }

  private withApprovals(incident: IncidentRecord, now: Date): IncidentRecord {
    return this.approvals ? { ...incident, ...this.approvals(incident, now) } : incident;
  }

  /** The DB CHECK constraint (invariant 8), mirrored. */
  private assertInvariant8(incident: IncidentRecord): void {
    const error = IncidentStateMachine.validateInvariant8(incident);
    if (error) throw new Error(`Invariant 8 violated for ${incident.id}: ${error}`);
  }
}

export class MemoryTaskQueue implements TaskQueue {
  private readonly table = new MemoryLeaseTable<TaskRecord>();

  /** `currentPin` stands in for the revision tables the Postgres store reads inside the completion transaction. */
  constructor(private readonly currentPin: (task: TaskRecord) => StatePin = (task) => task.pin) {}

  put(task: TaskRecord): void {
    this.table.put(task);
  }

  /** INSERT ... ON CONFLICT (task_id) DO NOTHING. */
  insert(task: TaskRecord): void {
    if (!this.table.get(task.id)) this.table.put(task);
  }

  get(id: string): TaskRecord | undefined {
    return this.table.get(id);
  }

  async forIncident(incidentId: IncidentId): Promise<TaskRecord[]> {
    return this.table.all().filter((t) => t.incident_id === incidentId);
  }

  async claim(owner: string, now: Date, leaseMs: number, limit: number): Promise<Lease<TaskRecord>[]> {
    return this.table.claim(
      owner,
      now,
      leaseMs,
      limit,
      (t) => (t.status === "QUEUED" && t.available_at <= now) || t.status === "RUNNING",
      (a, b) => a.available_at.getTime() - b.available_at.getTime(),
      (t) => ({ ...t, status: "RUNNING", attempts: t.attempts + 1 }),
    );
  }

  async complete(lease: Lease<TaskRecord>, now: Date, outcome: TaskOutcome): Promise<TaskStatus | "LEASE_LOST"> {
    const task = lease.row;
    const next = ((): TaskRecord => {
      switch (outcome.kind) {
        case "RESULT": {
          const current = pinsMatch(this.currentPin(task), task.pin);
          return { ...task, status: current ? "COMPLETED" : "STALE", result: outcome.result, error: current ? null : "Input revisions drifted before completion" };
        }
        case "STALE":
          return { ...task, status: "STALE", result: outcome.result, error: outcome.reason };
        case "RETRY":
          return { ...task, status: "QUEUED", available_at: outcome.retry_at, error: outcome.error };
        case "FAILED":
          return { ...task, status: "FAILED", error: outcome.error };
      }
    })();
    return this.table.commit(lease, now, next) === "COMMITTED" ? next.status : "LEASE_LOST";
  }
}

export class MemoryReceiptReader implements ReceiptReader {
  constructor(private readonly store: MemoryGatewayStore) {}

  async unresolved(incidentId: IncidentId): Promise<ActionReceipt[]> {
    return [...this.store.receipts.values()].filter((r) => r.incident_id === incidentId && (r.status === "UNCERTAIN" || r.status === "FAILED"));
  }
}

export class MemoryAuditLog implements AuditSink {
  readonly entries: AuditEntry[] = [];

  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}
