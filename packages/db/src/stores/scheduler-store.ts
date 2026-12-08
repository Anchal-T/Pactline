import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { IncidentStateMachine, type IncidentId, type IncidentState, type IncidentStatus, type SpecialistResult, type SpecialistRole, type StatePin, type TaskId } from "@pactline/domain";
import type { DB } from "../client.js";
import { approvals, incidentAuditEvents, incidents, subjectRevisions } from "../schema/incidents.js";
import { actionReceipts, incidentActionProposals, incidentDecisionRecords, incidentIssueAcks, specialistTasks } from "../schema/runtime.js";
import { COMPLIANCE_ROLE, complianceFindingRecords, insertComplianceFindings } from "./compliance-results.js";
import { PostgresGatewayStore, type ActionClass, type ActionReceiptRecord } from "./gateway-store.js";
import { currentOperatorApproval, operatorApprovalExpiry, operatorApprovalId, OPERATOR_PLAN_APPROVAL_SCOPE } from "./operator-approval.js";

/*
 * Postgres implementation of the @pactline/incident-runtime storage ports (IncidentQueue, TaskQueue,
 * ReceiptReader), following the SQL contract documented in that package's ports.ts. These classes structurally
 * satisfy the ports without importing them, as PostgresGatewayStore does for ExecutionGateway.
 *
 * Every timestamp written or compared is the caller's `now` (the runtime Clock), never the database's now().
 */

export type SchedulerLeaseToken = string & { readonly _brand: "LeaseToken" };

export interface SchedulerLease<T> {
  readonly row: T;
  readonly token: SchedulerLeaseToken;
  readonly owner: string;
  readonly expires_at: Date;
  readonly version: number;
}

export type SchedulerCommitOutcome = "COMMITTED" | "LEASE_LOST" | "APPROVAL_INVALID" | "REQUEST_INVALID";

export type SchedulerIncident = Omit<IncidentState, "id" | "version"> & {
  id: IncidentId;
  follow_ups: number;
  failures: number;
};

/** Mirrors ExecutionGateway's ActionProposal. */
export interface ActionProposalRecord {
  action_id: string;
  action_type: string;
  action_class?: ActionClass;
  incident_id: string | null;
  actor: string;
  reason: string;
  subject_id?: string;
  approval_id?: string;
  arguments: Record<string, unknown>;
  tainted_arguments?: string[];
  recipient?: string;
  template_id?: string;
  metadata?: Record<string, unknown>;
}

export type DecisionRecordKind = "PLAN" | "APPROVAL_REQUEST";

/** Mirrors the runtime's DecisionRecord: a plan revision or an approval request, kept only if its review commits. */
export interface DecisionRecordRow {
  id: string;
  kind: DecisionRecordKind;
  body: Record<string, unknown>;
  /** A PLAN record's plan becomes the subject's current plan_rev in the commit (see advancePlanRevision). */
  advances_plan_rev?: { subject_id: string; plan_rev: string };
}

export interface ActionHandoff {
  receipt_id: string | null;
  error: string | null;
}

export interface RefusedActionRecord {
  action_id: string;
  action_type: string;
  error: string;
}

type IncidentRow = typeof incidents.$inferSelect;

const PIN_KEYS = ["requirement_rev", "config_rev", "offer_rev", "plan_rev", "schedule_rev"] as const;

export class PostgresIncidentQueue {
  constructor(private readonly db: DB) {}

  /** One statement: lease up to `limit` due incidents, skipping rows another worker is claiming. */
  async claimDue(owner: string, now: Date, leaseMs: number, limit: number): Promise<SchedulerLease<SchedulerIncident>[]> {
    const expires = new Date(now.getTime() + leaseMs);
    const due = this.db
      .select({ id: incidents.id })
      .from(incidents)
      .where(
        and(
          ne(incidents.status, "CLOSED"),
          lte(incidents.nextReviewAt, now),
          or(isNull(incidents.leaseExpiresAt), lte(incidents.leaseExpiresAt, now)),
        ),
      )
      .orderBy(asc(incidents.nextReviewAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    const rows = await this.db
      .update(incidents)
      .set({ leaseHolder: owner, leaseToken: sql`gen_random_uuid()`, leaseExpiresAt: expires })
      .where(inArray(incidents.id, due))
      .returning();
    if (rows.length === 0) return [];

    const grants = await this.db
      .select()
      .from(approvals)
      .where(
        and(
          inArray(approvals.incidentId, rows.map((r) => r.id)),
          eq(approvals.outcome, "GRANTED"),
          isNull(approvals.invalidatedAt),
        ),
      );
    return Promise.all(rows
      .sort((a, b) => a.nextReviewAt!.getTime() - b.nextReviewAt!.getTime())
      .map(async (row) => ({
        row: toIncident(row, grants.filter((g) => g.incidentId === row.id), now,
          row.status === "AWAITING_APPROVAL" ? await grantedOperatorApprovalId(this.db, row, now) : null),
        token: row.leaseToken as SchedulerLeaseToken,
        owner,
        expires_at: expires,
        version: row.version,
      })));
  }

  /**
   * Compare-and-set on lease token, lease expiry and version; the decided actions are recorded, the dispatched
   * specialist tasks queued and the decision records (plans, approval requests) inserted in the same transaction.
   */
  async commit(
    lease: SchedulerLease<SchedulerIncident>,
    now: Date,
    next: SchedulerIncident,
    actions: readonly ActionProposalRecord[],
    tasks: readonly SchedulerTask[] = [],
    records: readonly DecisionRecordRow[] = [],
  ): Promise<SchedulerCommitOutcome> {
    try {
      return await this.commitDecision(lease, now, next, actions, tasks, records);
    } catch (error) {
      // The whole transaction rolled back, so the lease is intact and the runtime can record a failed review.
      if (error instanceof InvalidOperatorRequestError) return "REQUEST_INVALID";
      throw error;
    }
  }

  private async commitDecision(
    lease: SchedulerLease<SchedulerIncident>,
    now: Date,
    next: SchedulerIncident,
    actions: readonly ActionProposalRecord[],
    tasks: readonly SchedulerTask[],
    records: readonly DecisionRecordRow[],
  ): Promise<SchedulerCommitOutcome> {
    return this.db.transaction(async (tx) => {
      if (next.status !== lease.row.status) {
        const [row] = await tx.select().from(incidents).where(eq(incidents.id, lease.row.id)).for("update");
        if (!row || row.leaseToken !== lease.token || !row.leaseExpiresAt || row.leaseExpiresAt <= now || row.version !== lease.version) return "LEASE_LOST";
        const grants = await tx
          .select()
          .from(approvals)
          .where(and(eq(approvals.incidentId, row.id), eq(approvals.outcome, "GRANTED"), isNull(approvals.invalidatedAt)))
          .for("share");
        const planApprovalId = row.status === "AWAITING_APPROVAL" && next.status === "EXECUTING"
          ? await grantedOperatorApprovalId(tx, row, now)
          : null;
        if (IncidentStateMachine.recheckTransition({ ...toIncident(row, grants, now, planApprovalId), version: row.version }, next)) return "APPROVAL_INVALID";
      }
      const updated = await tx
        .update(incidents)
        .set({
          status: next.status,
          owner: next.owner,
          nextAction: next.next_action,
          blocker: next.blocker,
          nextReviewAt: next.next_review_at,
          followUps: next.follow_ups,
          reviewFailures: next.failures,
          version: sql`${incidents.version} + 1`,
          leaseHolder: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
          closedAt: next.status === "CLOSED" ? now : null,
        })
        .where(
          and(
            eq(incidents.id, lease.row.id),
            eq(incidents.leaseToken, lease.token),
            gt(incidents.leaseExpiresAt, now),
            eq(incidents.version, lease.version),
          ),
        )
        .returning({ id: incidents.id, projectId: incidents.projectId, subjectId: sql<string>`coalesce(${incidents.poLineId}, ${incidents.packageId})` });
      if (updated.length === 0) return "LEASE_LOST";

      if (tasks.length > 0) {
        await tx
          .insert(specialistTasks)
          .values(
            tasks.map((t) => ({
              taskId: taskUuid(t.id),
              incidentId: lease.row.id,
              projectId: updated[0]!.projectId,
              role: t.specialist,
              // The operator's brief, stored as given: null when it named no objective or evidence (ANC-90).
              objective: t.objective ?? null,
              evidenceRefs: t.evidence_refs ? [...t.evidence_refs] : null,
              inputPayload: { ...(t.input as Record<string, unknown>) },
              statePin: { ...t.pin } as Record<string, unknown>,
              pinSubjectId: t.subject_id ?? null,
              status: TASK_STATUS.QUEUED,
              availableAt: t.available_at,
              createdAt: now,
            })),
          )
          .onConflictDoNothing({ target: specialistTasks.taskId });
      }

      if (actions.length > 0) {
        await tx
          .insert(incidentActionProposals)
          .values(
            actions.map((a) => ({
              actionId: a.action_id,
              incidentId: lease.row.id,
              proposal: a as unknown as Record<string, unknown>,
              recordedAt: now,
            })),
          )
          .onConflictDoNothing({ target: incidentActionProposals.actionId });
      }
      if (records.length > 0) {
        await tx
          .insert(incidentDecisionRecords)
          .values(records.map((r) => ({ recordId: r.id, incidentId: lease.row.id, kind: r.kind, body: r.body, recordedAt: now })))
          .onConflictDoNothing({ target: incidentDecisionRecords.recordId });
        for (const r of records) if (r.advances_plan_rev) await advancePlanRevision(tx, r.advances_plan_rev.subject_id, r.advances_plan_rev.plan_rev, now);
        // Human plan decisions are represented in the existing approval queue, in this same commit.
        // They use a dedicated scope and DRAFT class: a plan acknowledgement cannot authorize an external action.
        for (const r of records) {
          if (r.kind === "APPROVAL_REQUEST" && typeof r.body.approval_request_id === "string") {
            await materializePlanApproval(tx, r, lease.row.id, updated[0]!.subjectId, now);
          }
        }
      }
      if (next.status !== lease.row.status) {
        await tx.insert(incidentAuditEvents).values({
          incidentId: lease.row.id,
          eventType: "STATUS_TRANSITION",
          fromStatus: lease.row.status,
          toStatus: next.status,
          actor: lease.owner,
          reason: next.blocker ?? next.next_action ?? "Scheduled review",
          occurredAt: now,
        });
      }
      return "COMMITTED";
    });
  }

  /** Committed decision records of one kind for the incident, oldest first. */
  async decisionRecords(incidentId: IncidentId, kind: DecisionRecordKind): Promise<DecisionRecordRow[]> {
    const rows = await this.db
      .select()
      .from(incidentDecisionRecords)
      .where(and(eq(incidentDecisionRecords.incidentId, incidentId), eq(incidentDecisionRecords.kind, kind)))
      .orderBy(asc(incidentDecisionRecords.recordedAt), asc(incidentDecisionRecords.recordId));
    return rows.map((r) => ({ id: r.recordId, kind: r.kind as DecisionRecordKind, body: r.body }));
  }

  async pendingActions(limit: number): Promise<ActionProposalRecord[]> {
    const rows = await this.db
      .select({ proposal: incidentActionProposals.proposal })
      .from(incidentActionProposals)
      .where(isNull(incidentActionProposals.handedOffAt))
      .orderBy(asc(incidentActionProposals.recordedAt), asc(incidentActionProposals.actionId))
      .limit(limit);
    return rows.map((r) => r.proposal as unknown as ActionProposalRecord);
  }

  /** A refusal also makes the open incident due now, in the same transaction, so its next review escalates. */
  async markHandedOff(actionId: string, now: Date, handoff: ActionHandoff): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [stamped] = await tx
        .update(incidentActionProposals)
        .set({ handedOffAt: now, receiptId: handoff.receipt_id, error: handoff.error })
        .where(and(eq(incidentActionProposals.actionId, actionId), isNull(incidentActionProposals.handedOffAt)))
        .returning({ incidentId: incidentActionProposals.incidentId });
      if (!stamped) return false;
      if (handoff.error) {
        await tx
          .update(incidents)
          .set({ nextReviewAt: now, version: sql`${incidents.version} + 1`, updatedAt: now })
          .where(and(eq(incidents.id, stamped.incidentId), ne(incidents.status, "CLOSED")));
      }
      return true;
    });
  }

  async refusedActions(incidentId: IncidentId): Promise<RefusedActionRecord[]> {
    const rows = await this.db
      .select({ actionId: incidentActionProposals.actionId, proposal: incidentActionProposals.proposal, error: incidentActionProposals.error })
      .from(incidentActionProposals)
      .where(and(eq(incidentActionProposals.incidentId, incidentId), isNotNull(incidentActionProposals.error)))
      .orderBy(asc(incidentActionProposals.handedOffAt), asc(incidentActionProposals.actionId));
    return rows.map((r) => ({ action_id: r.actionId, action_type: String(r.proposal.action_type), error: r.error! }));
  }

  /** A repeated key keeps its first acknowledgement. */
  async acknowledgeIssues(incidentId: IncidentId, keys: readonly string[], actor: string, now: Date): Promise<void> {
    if (keys.length === 0) return;
    await this.db
      .insert(incidentIssueAcks)
      .values(keys.map((issueKey) => ({ incidentId, issueKey, acknowledgedBy: actor, acknowledgedAt: now })))
      .onConflictDoNothing({ target: [incidentIssueAcks.incidentId, incidentIssueAcks.issueKey] });
  }

  async acknowledgedIssues(incidentId: IncidentId): Promise<string[]> {
    const rows = await this.db.select({ key: incidentIssueAcks.issueKey }).from(incidentIssueAcks).where(eq(incidentIssueAcks.incidentId, incidentId));
    return rows.map((r) => r.key);
  }
}

class InvalidOperatorRequestError extends Error {
  constructor(recordId: string) {
    super(`Stale or invalid operator approval request ${recordId}`);
  }
}

/** Validate the persisted operator request against the just-committed current revisions before making it decidable. */
async function materializePlanApproval(tx: Tx, record: DecisionRecordRow, incidentId: string, subjectId: string, now: Date): Promise<void> {
  const body = record.body;
  const [current] = await tx.select().from(subjectRevisions).where(eq(subjectRevisions.subjectId, subjectId)).for("share");
  const expiresAt = current && operatorApprovalExpiry(body, incidentId, subjectId, current, now);
  if (!current || !expiresAt) throw new InvalidOperatorRequestError(record.id);
  await tx.insert(approvals).values({
    id: operatorApprovalId(record.id),
    incidentId,
    // recovery_plan_id is a domain record ID, not necessarily present in recovery_plans (the runtime plan store is
    // the committed decision record), so retain linkage through the request record ID and plan_rev pin instead.
    recoveryPlanId: null,
    scope: `${OPERATOR_PLAN_APPROVAL_SCOPE}${body.scope}`,
    subjectId,
    decision: "PENDING",
    outcome: "PENDING",
    requiredRole: body.required_role as string,
    actionClass: "DRAFT",
    requirementRev: current.requirementRev,
    configRev: current.configRev,
    offerRev: current.offerRev,
    planRev: current.planRev,
    scheduleRev: current.scheduleRev,
    expiresAt,
    evidenceRef: Array.isArray(body.evidence_refs) && typeof body.evidence_refs[0] === "string" ? body.evidence_refs[0] : null,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing({ target: approvals.id });
}

/** The approval flags are derived the same way IncidentRepo.transitionIncident derives them. */
function toIncident(row: IncidentRow, grants: (typeof approvals.$inferSelect)[], now: Date, currentPlanApprovalId: string | null): SchedulerIncident {
  const live = grants.filter((g) => g.expiresAt && g.expiresAt > now);
  return {
    id: row.id as IncidentId,
    status: row.status as IncidentStatus,
    owner: row.owner,
    next_action: row.nextAction,
    blocker: row.blocker,
    next_review_at: row.nextReviewAt,
    accepted_qty: Number(row.acceptedQty),
    required_qty: Number(row.requiredQty),
    has_valid_waiver: live.some((g) => g.id === row.waiverApprovalId && g.scope === "accept_waiver" && g.grantedRole === "PROJECT_MANAGER"),
    has_schedule_disposition: row.scheduleDisposition !== null,
    has_valid_approval: currentPlanApprovalId !== null && live.some((g) => g.id === currentPlanApprovalId),
    approval_expired: grants.length > 0 && live.length === 0,
    follow_ups: row.followUps,
    failures: row.reviewFailures,
  };
}

async function grantedOperatorApprovalId(db: Pick<DB, "select">, row: IncidentRow, now: Date): Promise<string | null> {
  const approval = await currentOperatorApproval(db, row.id, row.poLineId ?? row.packageId, now);
  return approval?.outcome === "GRANTED" ? approval.id : null;
}

export type SchedulerTaskStatus = "QUEUED" | "RUNNING" | "COMPLETED" | "STALE" | "FAILED";

export interface SchedulerTask {
  id: TaskId;
  incident_id: IncidentId;
  specialist: SpecialistRole;
  input: unknown;
  pin: StatePin;
  subject_id?: string | null;
  objective?: string | null;
  evidence_refs?: readonly string[] | null;
  status: SchedulerTaskStatus;
  attempts: number;
  available_at: Date;
  result: SpecialistResult | null;
  error: string | null;
}

export type SchedulerTaskOutcome =
  | { kind: "RESULT"; result: SpecialistResult }
  | { kind: "STALE"; result: SpecialistResult; reason: string }
  | { kind: "RETRY"; error: string; retry_at: Date }
  | { kind: "FAILED"; error: string };

const TASK_STATUS = { QUEUED: "PENDING", RUNNING: "CLAIMED", COMPLETED: "COMPLETED", STALE: "STALE", FAILED: "FAILED" } as const;
const FROM_DB: Record<string, SchedulerTaskStatus> = { PENDING: "QUEUED", CLAIMED: "RUNNING", COMPLETED: "COMPLETED", STALE: "STALE", FAILED: "FAILED", CANCELLED: "FAILED" };

/** specialist_tasks.task_id is a UUID; runtime task ids are deterministic strings, so the UUID is derived from them. */
export function taskUuid(id: string): string {
  const h = createHash("sha256").update(id).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function toTask(row: typeof specialistTasks.$inferSelect): SchedulerTask {
  return {
    id: row.taskId as TaskId,
    incident_id: row.incidentId as IncidentId,
    specialist: row.role as SpecialistRole,
    input: row.inputPayload,
    pin: row.statePin as StatePin,
    subject_id: row.pinSubjectId,
    objective: row.objective,
    evidence_refs: row.evidenceRefs,
    status: FROM_DB[row.status] ?? "FAILED",
    attempts: row.attemptCount,
    available_at: row.availableAt,
    result: row.resultEnvelope as SpecialistResult | null,
    error: row.error,
  };
}

export class PostgresTaskQueue {
  constructor(private readonly db: DB) {}

  /** Due: PENDING with available_at <= now, or CLAIMED by a worker whose lease expired. */
  async claim(owner: string, now: Date, leaseMs: number, limit: number): Promise<SchedulerLease<SchedulerTask>[]> {
    const expires = new Date(now.getTime() + leaseMs);
    const due = this.db
      .select({ id: specialistTasks.taskId })
      .from(specialistTasks)
      .where(
        and(
          isNotNull(specialistTasks.incidentId),
          or(isNull(specialistTasks.leaseExpiresAt), lte(specialistTasks.leaseExpiresAt, now)),
          or(
            and(eq(specialistTasks.status, TASK_STATUS.QUEUED), lte(specialistTasks.availableAt, now)),
            eq(specialistTasks.status, TASK_STATUS.RUNNING),
          ),
        ),
      )
      .orderBy(asc(specialistTasks.availableAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    const rows = await this.db
      .update(specialistTasks)
      .set({
        status: TASK_STATUS.RUNNING,
        attemptCount: sql`${specialistTasks.attemptCount} + 1`,
        leaseHolder: owner,
        leaseToken: sql`gen_random_uuid()`,
        leaseExpiresAt: expires,
      })
      .where(inArray(specialistTasks.taskId, due))
      .returning();
    return rows
      .sort((a, b) => a.availableAt.getTime() - b.availableAt.getTime())
      .map((row) => ({
        row: toTask(row),
        token: row.leaseToken as SchedulerLeaseToken,
        owner,
        expires_at: expires,
        version: row.version,
      }));
  }

  /**
   * CAS on the lease. A RESULT is checked against the pin subject's current revisions, read FOR SHARE in the
   * same transaction so a concurrent revision bump either lands first (STALE) or waits for this commit. A COMPLETED
   * S3 result also records its compliance findings in this transaction.
   */
  async complete(lease: SchedulerLease<SchedulerTask>, now: Date, outcome: SchedulerTaskOutcome): Promise<SchedulerTaskStatus | "LEASE_LOST"> {
    return this.db.transaction(async (tx) => {
      let next: { status: SchedulerTaskStatus; result?: SpecialistResult; error: string | null; availableAt?: Date };
      switch (outcome.kind) {
        case "RESULT": {
          const drift = await this.pinDrift(tx, lease.row.id, lease.row.pin);
          next = drift ? { status: "STALE", result: outcome.result, error: drift } : { status: "COMPLETED", result: outcome.result, error: null };
          break;
        }
        case "STALE":
          next = { status: "STALE", result: outcome.result, error: outcome.reason };
          break;
        case "RETRY":
          next = { status: "QUEUED", error: outcome.error, availableAt: outcome.retry_at };
          break;
        case "FAILED":
          next = { status: "FAILED", error: outcome.error };
          break;
      }
      const updated = await tx
        .update(specialistTasks)
        .set({
          status: TASK_STATUS[next.status],
          error: next.error,
          ...(next.result ? { resultEnvelope: next.result as unknown as Record<string, unknown> } : {}),
          ...(next.availableAt ? { availableAt: next.availableAt } : {}),
          completedAt: next.status === "QUEUED" ? null : now,
          version: sql`${specialistTasks.version} + 1`,
          leaseHolder: null,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(
          and(
            eq(specialistTasks.taskId, lease.row.id),
            eq(specialistTasks.leaseToken, lease.token),
            gt(specialistTasks.leaseExpiresAt, now),
            eq(specialistTasks.version, lease.version),
          ),
        )
        .returning({ id: specialistTasks.taskId });
      if (updated.length === 0) return "LEASE_LOST";
      // ANC-97: a current S3 result becomes compliance_findings in this transaction. A STALE one stays audit-only.
      if (next.status === "COMPLETED" && lease.row.specialist === COMPLIANCE_ROLE) {
        await insertComplianceFindings(tx, complianceFindingRecords(next.result));
      }
      return next.status;
    });
  }

  /** Every task of the incident, oldest first. */
  async forIncident(incidentId: IncidentId): Promise<SchedulerTask[]> {
    const rows = await this.db
      .select()
      .from(specialistTasks)
      .where(eq(specialistTasks.incidentId, incidentId))
      .orderBy(asc(specialistTasks.createdAt), asc(specialistTasks.taskId));
    return rows.map(toTask);
  }

  /** Null when every pinned revision is still current. A pin that cannot be checked counts as drifted. */
  private async pinDrift(tx: DrizzleTx, taskId: string, pin: StatePin): Promise<string | null> {
    const [task] = await tx.select({ subjectId: specialistTasks.pinSubjectId }).from(specialistTasks).where(eq(specialistTasks.taskId, taskId));
    if (!task?.subjectId) return "Task pin names no subject to verify against";
    const [current] = await tx.select().from(subjectRevisions).where(eq(subjectRevisions.subjectId, task.subjectId)).for("share");
    if (!current) return `No current revisions for ${task.subjectId}`;
    const revs: Record<(typeof PIN_KEYS)[number], string | null> = {
      requirement_rev: current.requirementRev,
      config_rev: current.configRev,
      offer_rev: current.offerRev,
      plan_rev: current.planRev,
      schedule_rev: current.scheduleRev,
    };
    for (const [key, value] of Object.entries(pin)) {
      if (value === undefined) continue;
      if (!(PIN_KEYS as readonly string[]).includes(key)) return `Pinned ${key} is not a tracked revision`;
      const held = revs[key as (typeof PIN_KEYS)[number]];
      if (held !== String(value)) return `Pinned ${key}=${value}, current is ${held ?? "none"}`;
    }
    return null;
  }
}

type DrizzleTx = Parameters<Parameters<DB["transaction"]>[0]>[0];

export class PostgresReceiptReader {
  private readonly gateway: PostgresGatewayStore;

  constructor(private readonly db: DB) {
    this.gateway = new PostgresGatewayStore(db);
  }

  /** Receipts for the incident that ended UNCERTAIN or FAILED, mapped by the gateway store. */
  async unresolved(incidentId: IncidentId): Promise<ActionReceiptRecord[]> {
    const keys = await this.db
      .select({ key: actionReceipts.idempotencyKey })
      .from(actionReceipts)
      .where(and(eq(actionReceipts.incidentId, incidentId), inArray(actionReceipts.status, ["UNCERTAIN", "FAILED"])))
      .orderBy(asc(actionReceipts.createdAt));
    if (keys.length === 0) return [];
    return this.gateway.transaction(async (tx) => {
      const receipts: ActionReceiptRecord[] = [];
      for (const { key } of keys) {
        const receipt = await tx.getReceiptByKey(key);
        if (receipt) receipts.push(receipt);
      }
      return receipts;
    });
  }
}

type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

/**
 * Invariant 4 for a committed plan: the subject's plan_rev becomes `planRev`, and every granted approval pinned to
 * another plan is invalidated, in the caller's transaction. Approvals that pin no plan are unaffected. A no-op when
 * the plan is already current, so a retried commit changes nothing.
 */
async function advancePlanRevision(tx: Tx, subjectId: string, planRev: string, now: Date): Promise<void> {
  const [current] = await tx.select().from(subjectRevisions).where(eq(subjectRevisions.subjectId, subjectId)).for("update");
  if (current?.planRev === planRev) return;
  if (current) {
    await tx.update(subjectRevisions).set({ planRev, updatedAt: now }).where(eq(subjectRevisions.subjectId, subjectId));
  } else {
    // The pipeline's subject is the incident's PO line.
    await tx.insert(subjectRevisions).values({ subjectId, subjectType: "POLine", planRev, updatedAt: now });
  }
  await tx
    .update(approvals)
    .set({ invalidatedAt: now, invalidationReason: `Plan revised to ${planRev}` })
    .where(and(
      eq(approvals.subjectId, subjectId),
      eq(approvals.outcome, "GRANTED"),
      isNull(approvals.invalidatedAt),
      isNotNull(approvals.planRev),
      ne(approvals.planRev, planRev),
    ));
}
