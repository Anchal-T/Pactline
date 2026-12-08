import { canonicalJson, type IncidentId, type NormalizedEvent, type IncidentState, type SpecialistResult, type SpecialistRole, type StatePin, type TaskId, type TransitionRequest } from "@pactline/domain";
import type { ActionProposal, ActionReceipt, ExecutionGateway } from "@pactline/execution-gateway";

/*
 * Storage ports for the durable scheduler. The Postgres WorldStore (ANC-31) implements them; the Memory* classes
 * in ./memory-stores.ts are the reference behaviour. Every claim and every commit is one short transaction, and no
 * transaction is ever open while a decider, a specialist or an external adapter runs.
 *
 * Claim (one statement):
 *   UPDATE t SET lease_owner = $owner, lease_token = gen_random_uuid(), lease_expires_at = $now + $leaseMs, ...
 *   WHERE id IN (SELECT id FROM t WHERE <due> AND (lease_expires_at IS NULL OR lease_expires_at <= $now)
 *                ORDER BY <due column> LIMIT $limit FOR UPDATE SKIP LOCKED)
 *   RETURNING *, version
 * SKIP LOCKED means two workers never block on, or both take, the same row. The claim does not bump `version`.
 *
 * Commit (compare-and-set):
 *   UPDATE t SET ..., version = version + 1, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL
 *   WHERE id = $id AND lease_token = $token AND lease_expires_at > $now AND version = $version
 * Zero rows updated means the lease expired, was taken over, or the row changed underneath: LEASE_LOST, and the
 * caller only writes an audit entry. Any other write to the row (a new revision, a human edit) bumps `version`.
 * A status change is re-validated in the same transaction with approvals read FOR SHARE at `$now`
 * (IncidentStateMachine.recheckTransition): an approval that lapsed since the claim refuses it as APPROVAL_INVALID.
 * `$now` is always the injected Clock's time, never the database's, so VirtualClock tests stay deterministic.
 *
 * Action handoff (transactional outbox): an incident commit inserts its decided actions into a proposals table
 * in the same transaction (INSERT ... ON CONFLICT (action_id) DO NOTHING), so a crash after the commit cannot
 * lose them. Every tickIncidents drains rows WHERE handed_off_at IS NULL through ExecutionGateway.enqueue and then
 * stamps handed_off_at. A crash between enqueue and the stamp only causes a second enqueue of the same action_id,
 * which the gateway's idempotency key turns into the existing receipt. A refused handoff has no receipt, so the
 * stamp also makes its incident due at once and refusedActions reports it, and the next review escalates.
 *
 * Specialist dispatch: a decision's tasks are inserted into specialist_tasks in the same transaction as the incident
 * commit (INSERT ... ON CONFLICT (task_id) DO NOTHING, ids derived from the incident version), so a crash cannot
 * lose a dispatch and a lost lease dispatches nothing.
 *
 * Decision records (plan revisions, approval requests) are inserted in the same transaction too
 * (INSERT INTO incident_decision_records ... ON CONFLICT (record_id) DO NOTHING).
 *
 * Issue acknowledgement: refused handoffs (keyed by action_id) and UNCERTAIN/FAILED receipts (keyed by
 * receipt_id:status) stay on record for good, so every review would escalate again. A human acknowledges them explicitly
 * through IncidentRuntime.acknowledgeIssues, which rejects keys that are not issues of that incident, records
 * INSERT INTO incident_issue_acks ... ON CONFLICT (incident_id, issue_key) DO NOTHING, and writes an audit entry.
 * Reviews skip acknowledged keys; a later issue has a new key and escalates as before. A status change never
 * acknowledges anything.
 */

export const pinsMatch = (a: StatePin, b: StatePin): boolean => canonicalJson(a) === canonicalJson(b);

/**
 * Why a specialist's reported input_versions contradict the task pin, or null. Only revisions both name are
 * compared: specialists also report their own counters (commitment_count, vendor_registry, ...), and a pinned
 * revision a specialist never reads cannot drift under it. The completion transaction still re-checks the whole
 * pin against the world.
 */
export function pinConflict(reported: StatePin, pinned: StatePin): string | null {
  for (const [key, value] of Object.entries(pinned)) {
    const read = reported[key];
    if (value !== undefined && read !== undefined && String(read) !== String(value)) return `read ${key}=${read}, pinned ${value}`;
  }
  return null;
}

/** Opens incidents for triggers (ANC-53 adds the Postgres opener). */
export interface IncidentOpener {
  /**
   * Open `incident` if absent, or make the open incident due now, recording `cause` (an event id) in the same
   * write. CLOSED when the incident exists and is closed (nothing written). HANDLED when `cause` already opened or
   * woke an incident (nothing written), so a replayed trigger cannot act twice.
   */
  openOrWake(incident: IncidentRecord, now: Date, cause: string): Promise<"OPENED" | "WOKEN" | "CLOSED" | "HANDLED">;
}

export type LeaseToken = string & { readonly _brand: "LeaseToken" };

export interface Lease<T> {
  /** The row as it stands after the claim. */
  readonly row: T;
  readonly token: LeaseToken;
  readonly owner: string;
  readonly expires_at: Date;
  /** Row version at claim time. */
  readonly version: number;
}

/**
 * APPROVAL_INVALID: the approval behind the transition lapsed. REQUEST_INVALID: a decision record could not be made
 * decidable (invalid scope or role, or its pins went stale). Both leave nothing committed and the lease intact.
 */
export type CommitOutcome = "COMMITTED" | "LEASE_LOST" | "APPROVAL_INVALID" | "REQUEST_INVALID";

export type IncidentRecord = Omit<IncidentState, "id" | "version"> & {
  id: IncidentId;
  /** Follow-ups sent in the current status. Reset on every status change. */
  follow_ups: number;
  /** Consecutive reviews that produced no valid decision. */
  failures: number;
};

export interface IncidentQueue {
  /** Due: status <> 'CLOSED' AND next_review_at <= $now, oldest first. */
  claimDue(owner: string, now: Date, leaseMs: number, limit: number): Promise<Lease<IncidentRecord>[]>;
  /**
   * CAS as above, recording `actions` for handoff, queueing `tasks` and inserting `records` in the same
   * transaction. `next` must satisfy the invariant-8 CHECK constraint, or the transaction fails and nothing is recorded.
   */
  commit(
    lease: Lease<IncidentRecord>,
    now: Date,
    next: IncidentRecord,
    actions: readonly ActionProposal[],
    tasks: readonly TaskRecord[],
    records: readonly DecisionRecord[],
  ): Promise<CommitOutcome>;
  /** Committed decision records of one kind for the incident, oldest first. */
  decisionRecords(incidentId: IncidentId, kind: DecisionRecordKind): Promise<DecisionRecord[]>;
  /** Committed actions not yet handed to the gateway, oldest first. Includes ones left by a crashed worker. */
  pendingActions(limit: number): Promise<ActionProposal[]>;
  /**
   * Stamps the handoff. False when another worker stamped it first. A refusal also sets the open incident's
   * next_review_at to `now` (bumping its version) in the same transaction.
   */
  markHandedOff(actionId: string, now: Date, handoff: Handoff): Promise<boolean>;
  /** Actions of the incident the gateway refused at handoff, oldest first. */
  refusedActions(incidentId: IncidentId): Promise<RefusedAction[]>;
  /** Records a human's acknowledgement of the incident's issues. Repeating a key keeps the first record. */
  acknowledgeIssues(incidentId: IncidentId, keys: readonly string[], actor: string, now: Date): Promise<void>;
  /** Issue keys (action_id or receipt_id) a human has acknowledged for the incident. */
  acknowledgedIssues(incidentId: IncidentId): Promise<string[]>;
}

export interface RefusedAction {
  action_id: string;
  action_type: string;
  error: string;
}

/** What the gateway said when the action was handed over: the receipt it queued, or why it refused. */
export interface Handoff {
  receipt_id: string | null;
  error: string | null;
}

export type TaskStatus = "QUEUED" | "RUNNING" | "COMPLETED" | "STALE" | "FAILED";

export interface TaskRecord {
  id: TaskId;
  incident_id: IncidentId;
  specialist: SpecialistRole;
  input: unknown;
  /** Revisions the task must be answered against. */
  pin: StatePin;
  /** Subject whose current revisions the pin is checked against on completion. */
  subject_id?: string | null;
  /** The operator's objective for the task, handed to the specialist unchanged. Null or absent: none was stored. */
  objective?: string | null;
  /** World-store evidence ids the operator asked the specialist to read. Null or absent: none were stored. */
  evidence_refs?: readonly string[] | null;
  status: TaskStatus;
  /** Claims so far, including ones whose worker died. Incremented by the claim. */
  attempts: number;
  available_at: Date;
  result: SpecialistResult | null;
  error: string | null;
}

export type TaskOutcome =
  | { kind: "RESULT"; result: SpecialistResult }
  /** The worker answered against other revisions than the task's pin. Kept for audit only. */
  | { kind: "STALE"; result: SpecialistResult; reason: string }
  | { kind: "RETRY"; error: string; retry_at: Date }
  | { kind: "FAILED"; error: string };

export interface TaskQueue {
  /** Due: QUEUED with available_at <= $now, or RUNNING with an expired lease. Sets RUNNING, attempts + 1. */
  claim(owner: string, now: Date, leaseMs: number, limit: number): Promise<Lease<TaskRecord>[]>;
  /**
   * CAS as above. For RESULT, the same transaction reads the current revisions FOR SHARE and compares them with
   * `pin`: equal stores COMPLETED, drifted stores STALE (result kept, never executable). RETRY re-queues at retry_at.
   */
  complete(lease: Lease<TaskRecord>, now: Date, outcome: TaskOutcome): Promise<TaskStatus | "LEASE_LOST">;
  /** Every task of the incident, oldest first: what the decider reads back as specialist results. */
  forIncident(incidentId: IncidentId): Promise<TaskRecord[]>;
}

export interface ReceiptReader {
  /** Receipts for the incident that ended UNCERTAIN or FAILED and so need a human. */
  unresolved(incidentId: IncidentId): Promise<ActionReceipt[]>;
}

export type AuditKind = "STALE_COMMIT" | "STALE_TASK_RESULT" | "DECISION_REJECTED" | "ACTION_REJECTED" | "ESCALATED" | "ISSUE_ACKNOWLEDGED" | "TRIGGER_FAILED";

export interface AuditEntry {
  at: Date;
  worker: string;
  kind: AuditKind;
  subject_id: string;
  detail: string;
}

export interface AuditSink {
  record(entry: AuditEntry): Promise<void>;
}

export type Outbox = Pick<ExecutionGateway, "authorize" | "enqueue" | "tickOutbox">;

/** An action the decider wants. The runtime assigns action_id and incident_id so retries share one idempotency key. */
export type ProposedAction = Omit<ActionProposal, "action_id" | "incident_id">;

/** A specialist the decider wants run. The runtime assigns the task id, so a retried review dispatches nothing twice. */
export interface TaskRequest {
  specialist: SpecialistRole;
  input: unknown;
  pin: StatePin;
  subject_id?: string | null;
  /** Stored with the task and handed to the specialist unchanged (see TaskRecord). */
  objective?: string | null;
  evidence_refs?: readonly string[] | null;
}

export type DecisionRecordKind = "PLAN" | "APPROVAL_REQUEST";

/**
 * Operator output that must exist only if its review commits: a plan revision, or an approval request for the human
 * queue. Inserted in the incident commit (ON CONFLICT (id) DO NOTHING), so a discarded review leaves nothing behind.
 */
export interface DecisionRecord {
  id: string;
  kind: DecisionRecordKind;
  body: Record<string, unknown>;
  /**
   * A PLAN record makes its plan the subject's current plan revision when it commits, in the same transaction:
   * `subject_revisions.plan_rev` becomes `plan_rev`, and granted approvals pinned to another plan are invalidated
   * (invariant 4). Without this, an approval request pinned to the new plan could never authorize an action.
   */
  advances_plan_rev?: { subject_id: string; plan_rev: string };
}

/** The subject revisions a committed plan advances. In memory, MemoryGatewayStore; in Postgres, the commit's own transaction. */
export interface PlanRevisionStore {
  /** Make `planRev` the subject's current plan revision; a no-op when it already is. */
  advancePlanRevision(subjectId: string, planRev: string, now: Date): Promise<void>;
}

/** What every decision may carry besides its kind: specialist tasks to queue and records to keep. */
interface DecisionWrites {
  tasks?: TaskRequest[];
  records?: DecisionRecord[];
}

export type Decision =
  | ({ kind: "HOLD"; next_review_at: Date; next_action?: string } & DecisionWrites)
  | ({ kind: "TRANSITION"; request: TransitionRequest; actions?: ProposedAction[] } & DecisionWrites)
  /** Chase the supplier and look again at next_review_at. The runtime escalates once the follow-up budget is spent. */
  | ({ kind: "FOLLOW_UP"; action: ProposedAction; next_review_at: Date } & Pick<DecisionWrites, "records">);

/** Read-only judgement over one due incident. Deterministic script in tests, OperatorDecider (LLM) in production. */
export type Decider = (incident: IncidentRecord, now: Date) => Promise<Decision>;

export type SpecialistRunner = (task: TaskRecord) => Promise<SpecialistResult>;

/**
 * Incident rules run on every newly stored event (docs/04 Observe -> Interpret): open an incident or make an open
 * one due now. Must be idempotent, and must not run the decider or any specialist itself.
 */
export type IncidentTrigger = (event: NormalizedEvent, now: Date) => Promise<void>;
