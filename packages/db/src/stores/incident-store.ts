import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { parseSpecialistEnvelope } from "@pactline/domain";
import type { DB } from "../client.js";
import * as t from "../schema/index.js";
import {
  diffPlanSteps,
  s1Assessment,
  uiConfidenceFromTier,
  type PlanChanges,
  type PlanStepLike,
  type S1Assessment,
  type UiConfidence,
} from "./incident-views.js";

/** Newest rows read per kind for one incident's timeline. */
const TIMELINE_KIND_LIMIT = 200;
const S1_ROLE = "S1_DELIVERY_RISK";

export interface IncidentSummaryRow {
  readonly id: string;
  readonly project_id: string;
  readonly package_id: string;
  readonly package_name: string;
  readonly equipment_type: string;
  readonly material_need_id: string;
  readonly required_qty: string;
  readonly synthetic: boolean;
  readonly status: string;
  readonly severity: string;
  readonly owner: string | null;
  readonly next_review_at: Date | null;
  readonly need_date: string;
  readonly days_until_need: number;
  /** From the latest COMPLETED S1 delivery-risk task; null when none exists or it carries no probability. */
  readonly p_on_time: number | null;
  /** From the same S1 task; null when no S1 result exists. */
  readonly confidence: UiConfidence | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface IncidentTimelineRow {
  readonly id: string;
  readonly timestamp: Date;
  readonly type: string;
  readonly summary: string;
  readonly source_link: string | null;
  readonly confidence: UiConfidence | null;
  readonly confidence_reason: string | null;
  readonly metadata: Record<string, unknown> | null;
}

export type PlanStepRow = PlanStepLike;

export interface CurrentPlanRow {
  readonly plan_id: string;
  readonly version: number;
  readonly steps: readonly PlanStepRow[];
  /** Step diff against the previous operator plan revision; null when there is no earlier revision. */
  readonly changes_from_previous: PlanChanges | null;
}

export interface IncidentDetailRow extends IncidentSummaryRow {
  readonly timeline: readonly IncidentTimelineRow[];
  readonly current_plan: CurrentPlanRow | null;
}

type PlanProjection = Omit<CurrentPlanRow, "changes_from_previous">;

export class IncidentStore {
  constructor(private readonly db: DB) {}

  /**
   * List all incidents with summary data.
   * Filters: status, severity (optional)
   */
  async listIncidents(filters?: {
    status?: string[];
    severity?: string[];
  }): Promise<readonly IncidentSummaryRow[]> {
    const conditions = [];
    if (filters?.status && filters.status.length > 0) {
      conditions.push(sql`${t.incidents.status} = ANY(${filters.status})`);
    }
    if (filters?.severity && filters.severity.length > 0) {
      conditions.push(sql`${t.incidents.severity} = ANY(${filters.severity})`);
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await this.db
      .select(incidentColumns())
      .from(t.incidents)
      .innerJoin(t.projects, eq(t.incidents.projectId, t.projects.id))
      .innerJoin(t.equipmentPackages, eq(t.incidents.packageId, t.equipmentPackages.id))
      .innerJoin(t.materialNeeds, eq(t.incidents.materialNeedId, t.materialNeeds.id))
      .where(whereClause)
      .orderBy(desc(t.incidents.updatedAt));

    const s1 = await latestS1Assessments(this.db, rows.map((row) => row.id));
    return rows.map((row) => incidentSummary(row, s1.get(row.id) ?? null));
  }

  /**
   * Get incident detail with timeline.
   */
  async getIncident(incidentId: string): Promise<IncidentDetailRow | null> {
    const rows = await this.db
      .select(incidentColumns())
      .from(t.incidents)
      .innerJoin(t.projects, eq(t.incidents.projectId, t.projects.id))
      .innerJoin(t.equipmentPackages, eq(t.incidents.packageId, t.equipmentPackages.id))
      .innerJoin(t.materialNeeds, eq(t.incidents.materialNeedId, t.materialNeeds.id))
      .where(eq(t.incidents.id, incidentId))
      .limit(1);

    if (rows.length === 0) return null;
    const row = rows[0]!;

    const [auditRows, taskRows, approvalRows, receiptRows, planRows, decisionPlanRows, s1] = await Promise.all([
      this.db
        .select({
          id: t.incidentAuditEvents.id,
          timestamp: t.incidentAuditEvents.occurredAt,
          type: t.incidentAuditEvents.eventType,
          summary: t.incidentAuditEvents.reason,
          actor: t.incidentAuditEvents.actor,
          from_status: t.incidentAuditEvents.fromStatus,
          to_status: t.incidentAuditEvents.toStatus,
          metadata: t.incidentAuditEvents.metadata,
        })
        .from(t.incidentAuditEvents)
        .where(eq(t.incidentAuditEvents.incidentId, incidentId))
        .orderBy(t.incidentAuditEvents.occurredAt),
      this.db
        .select({
          task_id: t.specialistTasks.taskId,
          role: t.specialistTasks.role,
          status: t.specialistTasks.status,
          objective: t.specialistTasks.objective,
          envelope: t.specialistTasks.resultEnvelope,
          created_at: t.specialistTasks.createdAt,
          completed_at: t.specialistTasks.completedAt,
        })
        .from(t.specialistTasks)
        .where(eq(t.specialistTasks.incidentId, incidentId))
        .orderBy(desc(t.specialistTasks.createdAt))
        .limit(TIMELINE_KIND_LIMIT),
      this.db
        .select({
          id: t.approvals.id,
          scope: t.approvals.scope,
          outcome: t.approvals.outcome,
          decision: t.approvals.decision,
          required_role: t.approvals.requiredRole,
          action_class: t.approvals.actionClass,
          created_at: t.approvals.createdAt,
          decided_at: t.approvals.decidedAt,
          granted_at: t.approvals.grantedAt,
          expires_at: t.approvals.expiresAt,
          invalidated_at: t.approvals.invalidatedAt,
          invalidation_reason: t.approvals.invalidationReason,
        })
        .from(t.approvals)
        .where(eq(t.approvals.incidentId, incidentId))
        .orderBy(desc(t.approvals.createdAt))
        .limit(TIMELINE_KIND_LIMIT),
      this.db
        .select({
          receipt_id: t.actionReceipts.receiptId,
          action_type: t.actionReceipts.actionType,
          action_class: t.actionReceipts.actionClass,
          status: t.actionReceipts.status,
          created_at: t.actionReceipts.createdAt,
          dispatched_at: t.actionReceipts.dispatchedAt,
          confirmed_at: t.actionReceipts.confirmedAt,
        })
        .from(t.actionReceipts)
        .where(eq(t.actionReceipts.incidentId, incidentId))
        .orderBy(desc(t.actionReceipts.createdAt))
        .limit(TIMELINE_KIND_LIMIT),
      // Operator plans are committed in incident_decision_records. Keep the older
      // recovery_plans projection available and show whichever plan was recorded latest.
      this.db
        .select({
          plan_id: t.recoveryPlans.id,
          revision: t.recoveryPlans.revision,
          status: t.recoveryPlans.status,
          recorded_at: t.recoveryPlans.createdAt,
        })
        .from(t.recoveryPlans)
        .where(eq(t.recoveryPlans.incidentId, incidentId))
        .orderBy(desc(t.recoveryPlans.revision))
        .limit(1),
      this.db
        .select({ body: t.incidentDecisionRecords.body, recorded_at: t.incidentDecisionRecords.recordedAt })
        .from(t.incidentDecisionRecords)
        .where(and(eq(t.incidentDecisionRecords.incidentId, incidentId), eq(t.incidentDecisionRecords.kind, "PLAN")))
        .orderBy(desc(t.incidentDecisionRecords.recordedAt))
        .limit(2),
      latestS1Assessments(this.db, [incidentId]),
    ]);

    const taskTimeline = taskTimelineEntries(taskRows);
    const timeline: IncidentTimelineRow[] = [
      ...auditRows.map((r): IncidentTimelineRow => ({
        id: r.id,
        timestamp: r.timestamp,
        type: mapEventTypeToTimelineType(r.type),
        summary: r.summary || generateSummary(r.type, r.from_status, r.to_status, r.actor),
        source_link: null,
        confidence: null,
        confidence_reason: null,
        metadata: r.metadata ?? null,
      })),
      ...taskTimeline.delegations,
      ...taskTimeline.findings,
      ...approvalRows.map(approvalEntry),
      ...receiptRows.map(receiptEntry),
    ].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

    const decisionPlan = decisionPlanRows[0] ? operatorPlanProjection(decisionPlanRows[0].body) : null;
    const previousDecisionPlan = decisionPlanRows[1] ? operatorPlanProjection(decisionPlanRows[1].body) : null;
    const recoveryPlan = planRows[0];

    let current_plan: CurrentPlanRow | null = null;
    if (decisionPlan && (!recoveryPlan || decisionPlanRows[0]!.recorded_at >= recoveryPlan.recorded_at)) {
      current_plan = {
        ...decisionPlan,
        changes_from_previous: previousDecisionPlan
          ? diffPlanSteps(previousDecisionPlan.steps, decisionPlan.steps)
          : null,
      };
    } else if (recoveryPlan) {
      const steps = await this.db
        .select({
          step_id: t.recoveryActions.id,
          description: t.recoveryActions.description,
          status: t.recoveryActions.status,
          assigned_to: t.recoveryActions.requiredApprovalRole,
        })
        .from(t.recoveryActions)
        .where(eq(t.recoveryActions.recoveryPlanId, recoveryPlan.plan_id))
        .orderBy(t.recoveryActions.seq);

      current_plan = {
        plan_id: recoveryPlan.plan_id,
        version: recoveryPlan.revision,
        steps: steps.map((s) => ({
          step_id: s.step_id,
          description: s.description,
          status: s.status,
          assigned_to: s.assigned_to,
        })),
        changes_from_previous: null,
      };
    }

    return { ...incidentSummary(row, s1.get(incidentId) ?? null), timeline, current_plan };
  }
}

function incidentColumns() {
  return {
    id: t.incidents.id,
    project_id: t.incidents.projectId,
    project_name: t.projects.name,
    package_id: t.incidents.packageId,
    package_name: t.equipmentPackages.description,
    equipment_type: t.equipmentPackages.type,
    material_need_id: t.incidents.materialNeedId,
    required_qty: t.incidents.requiredQty,
    status: t.incidents.status,
    severity: t.incidents.severity,
    owner: t.incidents.owner,
    next_review_at: t.incidents.nextReviewAt,
    need_date: t.materialNeeds.requiredUsableDate,
    created_at: t.incidents.createdAt,
    updated_at: t.incidents.updatedAt,
  };
}

interface IncidentColumnRow {
  readonly id: string;
  readonly project_id: string;
  readonly project_name: string;
  readonly package_id: string;
  readonly package_name: string;
  readonly equipment_type: string;
  readonly material_need_id: string;
  readonly required_qty: string;
  readonly status: string;
  readonly severity: string;
  readonly owner: string | null;
  readonly next_review_at: Date | null;
  readonly need_date: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

/** Latest COMPLETED S1 result per incident (a STALE or failed run is never shown as current). */
async function latestS1Assessments(db: DB, incidentIds: readonly string[]): Promise<Map<string, S1Assessment>> {
  const assessments = new Map<string, S1Assessment>();
  if (incidentIds.length === 0) return assessments;
  const rows = await db
    .selectDistinctOn([t.specialistTasks.incidentId], {
      incident_id: t.specialistTasks.incidentId,
      envelope: t.specialistTasks.resultEnvelope,
    })
    .from(t.specialistTasks)
    .where(and(
      eq(t.specialistTasks.role, S1_ROLE),
      eq(t.specialistTasks.status, "COMPLETED"),
      inArray(t.specialistTasks.incidentId, [...incidentIds]),
    ))
    .orderBy(
      t.specialistTasks.incidentId,
      sql`${t.specialistTasks.completedAt} DESC NULLS LAST`,
      desc(t.specialistTasks.createdAt),
    );
  for (const row of rows) {
    if (!row.incident_id) continue;
    const assessment = s1Assessment(row.envelope);
    if (assessment) assessments.set(row.incident_id, assessment);
  }
  return assessments;
}

function incidentSummary(row: IncidentColumnRow, s1: S1Assessment | null): IncidentSummaryRow {
  const { project_name, ...fields } = row;
  const today = new Date().toISOString().slice(0, 10);
  return {
    ...fields,
    synthetic: project_name.endsWith(" (SANDBOX)"),
    days_until_need: (Date.parse(row.need_date) - Date.parse(today)) / 86_400_000,
    p_on_time: s1?.p_on_time ?? null,
    confidence: s1?.confidence ?? null,
  };
}

interface TaskRow {
  readonly task_id: string;
  readonly role: string;
  readonly status: string;
  readonly objective: string;
  readonly envelope: Record<string, unknown> | null;
  readonly created_at: Date;
  readonly completed_at: Date | null;
}

/** Delegations (one per specialist task) and the findings their completed results carry. */
function taskTimelineEntries(rows: readonly TaskRow[]): {
  delegations: IncidentTimelineRow[];
  findings: IncidentTimelineRow[];
} {
  const delegations: IncidentTimelineRow[] = [];
  const findings: IncidentTimelineRow[] = [];
  for (const task of rows) {
    const timestamp = task.completed_at ?? task.created_at;
    const envelope = task.status === "COMPLETED" || task.status === "STALE" ? parseSpecialistEnvelope(task.envelope) : null;
    const confidence = envelope ? uiConfidenceFromTier(envelope.confidence.tier) : null;
    const confidenceReason = envelope?.confidence.reason ?? null;
    delegations.push({
      id: `task:${task.task_id}`,
      timestamp,
      type: "delegation",
      summary: `${task.role} ${task.status.toLowerCase()}: ${task.objective}`,
      source_link: null,
      confidence,
      confidence_reason: confidenceReason,
      metadata: { role: task.role, status: task.status },
    });
    for (const finding of envelope?.findings ?? []) {
      findings.push({
        id: `finding:${task.task_id}:${finding.finding_id}`,
        timestamp,
        type: "finding",
        summary: finding.message,
        source_link: null,
        confidence,
        confidence_reason: confidenceReason,
        metadata: { role: task.role, code: finding.code, severity: finding.severity, finding_type: finding.type },
      });
    }
  }
  return { delegations, findings: findings.slice(0, TIMELINE_KIND_LIMIT) };
}

interface ApprovalRow {
  readonly id: string;
  readonly scope: string;
  readonly outcome: string;
  readonly decision: string;
  readonly required_role: string | null;
  readonly action_class: string | null;
  readonly created_at: Date;
  readonly decided_at: Date | null;
  readonly granted_at: Date | null;
  readonly expires_at: Date | null;
  readonly invalidated_at: Date | null;
  readonly invalidation_reason: string | null;
}

function approvalEntry(row: ApprovalRow): IncidentTimelineRow {
  const invalid = row.invalidated_at
    ? `; invalidated (${row.invalidation_reason ?? "revision changed"})`
    : "";
  return {
    id: `approval:${row.id}`,
    timestamp: row.granted_at ?? row.decided_at ?? row.created_at,
    type: "approval",
    summary: `Approval for ${row.scope}: ${row.outcome.toLowerCase()}${invalid}`,
    source_link: null,
    confidence: null,
    confidence_reason: null,
    metadata: {
      decision: row.decision,
      required_role: row.required_role,
      action_class: row.action_class,
      expires_at: row.expires_at?.toISOString() ?? null,
    },
  };
}

interface ReceiptRow {
  readonly receipt_id: string;
  readonly action_type: string;
  readonly action_class: string;
  readonly status: string;
  readonly created_at: Date;
  readonly dispatched_at: Date | null;
  readonly confirmed_at: Date | null;
}

function receiptEntry(row: ReceiptRow): IncidentTimelineRow {
  return {
    id: `receipt:${row.receipt_id}`,
    timestamp: row.confirmed_at ?? row.dispatched_at ?? row.created_at,
    type: "receipt",
    summary: `${row.action_type} ${row.status.toLowerCase()}`,
    source_link: null,
    confidence: null,
    confidence_reason: null,
    metadata: { action_class: row.action_class, status: row.status },
  };
}

function operatorPlanProjection(body: Record<string, unknown>): PlanProjection | null {
  const planId = body.plan_id;
  const revision = body.revision;
  const rawSteps = body.steps;
  if (typeof planId !== "string" || typeof revision !== "number" || !Array.isArray(rawSteps)) return null;

  return {
    plan_id: planId,
    version: revision,
    steps: rawSteps.flatMap((raw): PlanStepRow[] => {
      if (!raw || typeof raw !== "object") return [];
      const step = raw as Record<string, unknown>;
      if (typeof step.step_id !== "string" || typeof step.title !== "string") return [];
      return [{
        step_id: step.step_id,
        description: step.title,
        status: typeof step.status === "string" ? step.status : "PENDING",
        assigned_to: typeof step.specialist === "string" ? step.specialist : null,
      }];
    }),
  };
}

function mapEventTypeToTimelineType(eventType: string): string {
  if (eventType.includes("STATUS")) return "event";
  if (eventType.includes("DELEGAT")) return "delegation";
  if (eventType.includes("FINDING")) return "finding";
  if (eventType.includes("APPROVAL")) return "approval";
  if (eventType.includes("RECEIPT")) return "receipt";
  if (eventType.includes("PLAN")) return "plan_step";
  return "event";
}

function generateSummary(
  eventType: string,
  fromStatus: string | null,
  toStatus: string | null,
  actor: string
): string {
  if (fromStatus && toStatus) {
    return `Status changed from ${fromStatus} to ${toStatus} by ${actor}`;
  }
  return `${eventType} by ${actor}`;
}
