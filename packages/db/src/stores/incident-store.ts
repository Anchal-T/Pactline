import { and, desc, eq, sql } from "drizzle-orm";
import type { DB } from "../client.js";
import * as t from "../schema/index.js";

export interface IncidentSummaryRow {
  readonly id: string;
  readonly project_id: string;
  readonly package_id: string;
  readonly package_name: string;
  readonly material_need_id: string;
  readonly required_qty: string;
  readonly synthetic: boolean;
  readonly status: string;
  readonly severity: string;
  readonly owner: string | null;
  readonly next_review_at: Date | null;
  readonly need_date: string;
  readonly days_until_need: number;
  readonly p_on_time: number | null;
  readonly confidence: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface IncidentTimelineRow {
  readonly id: string;
  readonly timestamp: Date;
  readonly type: string;
  readonly summary: string;
  readonly source_link: string | null;
  readonly confidence: string | null;
  readonly confidence_reason: string | null;
  readonly metadata: Record<string, unknown> | null;
}

export interface IncidentDetailRow extends IncidentSummaryRow {
  readonly timeline: readonly IncidentTimelineRow[];
  readonly current_plan: {
    readonly plan_id: string;
    readonly version: number;
    readonly steps: readonly {
      readonly step_id: string;
      readonly description: string;
      readonly status: string;
      readonly assigned_to: string | null;
    }[];
  } | null;
}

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
      .select({
        id: t.incidents.id,
        project_id: t.incidents.projectId,
        project_name: t.projects.name,
        package_id: t.incidents.packageId,
        package_name: t.equipmentPackages.description,
        material_need_id: t.incidents.materialNeedId,
        required_qty: t.incidents.requiredQty,
        status: t.incidents.status,
        severity: t.incidents.severity,
        owner: t.incidents.owner,
        next_review_at: t.incidents.nextReviewAt,
        need_date: t.materialNeeds.requiredUsableDate,
        created_at: t.incidents.createdAt,
        updated_at: t.incidents.updatedAt,
      })
      .from(t.incidents)
      .innerJoin(t.projects, eq(t.incidents.projectId, t.projects.id))
      .innerJoin(t.equipmentPackages, eq(t.incidents.packageId, t.equipmentPackages.id))
      .innerJoin(t.materialNeeds, eq(t.incidents.materialNeedId, t.materialNeeds.id))
      .where(whereClause)
      .orderBy(desc(t.incidents.updatedAt));

    return rows.map(incidentSummary);
  }

  /**
   * Get incident detail with timeline.
   */
  async getIncident(incidentId: string): Promise<IncidentDetailRow | null> {
    const rows = await this.db
      .select({
        id: t.incidents.id,
        project_id: t.incidents.projectId,
        project_name: t.projects.name,
        package_id: t.incidents.packageId,
        package_name: t.equipmentPackages.description,
        material_need_id: t.incidents.materialNeedId,
        required_qty: t.incidents.requiredQty,
        status: t.incidents.status,
        severity: t.incidents.severity,
        owner: t.incidents.owner,
        next_review_at: t.incidents.nextReviewAt,
        need_date: t.materialNeeds.requiredUsableDate,
        created_at: t.incidents.createdAt,
        updated_at: t.incidents.updatedAt,
      })
      .from(t.incidents)
      .innerJoin(t.projects, eq(t.incidents.projectId, t.projects.id))
      .innerJoin(t.equipmentPackages, eq(t.incidents.packageId, t.equipmentPackages.id))
      .innerJoin(t.materialNeeds, eq(t.incidents.materialNeedId, t.materialNeeds.id))
      .where(eq(t.incidents.id, incidentId))
      .limit(1);

    if (rows.length === 0) return null;
    const row = rows[0]!;

    // Get timeline (audit events)
    const timelineRows = await this.db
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
      .orderBy(t.incidentAuditEvents.occurredAt);

    const timeline: IncidentTimelineRow[] = timelineRows.map((t) => ({
      id: t.id,
      timestamp: t.timestamp,
      type: mapEventTypeToTimelineType(t.type),
      summary: t.summary || generateSummary(t.type, t.from_status, t.to_status, t.actor),
      source_link: null, // TODO: extract from metadata
      confidence: null, // TODO: extract from metadata
      confidence_reason: null,
      metadata: t.metadata ?? null,
    }));

    // Operator plans are committed in incident_decision_records. Keep the older
    // recovery_plans projection available and show whichever plan was recorded latest.
    const [planRows, decisionPlanRows] = await Promise.all([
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
        .limit(1),
    ]);

    let current_plan: IncidentDetailRow["current_plan"] = null;
    const decisionPlan = decisionPlanRows[0] ? operatorPlanProjection(decisionPlanRows[0].body) : null;
    const recoveryPlan = planRows[0];
    if (decisionPlan && (!recoveryPlan || decisionPlanRows[0]!.recorded_at >= recoveryPlan.recorded_at)) {
      current_plan = decisionPlan;
    } else if (recoveryPlan) {
      const plan = recoveryPlan;
      const steps = await this.db
        .select({
          step_id: t.recoveryActions.id,
          description: t.recoveryActions.description,
          status: t.recoveryActions.status,
          assigned_to: t.recoveryActions.requiredApprovalRole,
        })
        .from(t.recoveryActions)
        .where(eq(t.recoveryActions.recoveryPlanId, plan.plan_id))
        .orderBy(t.recoveryActions.seq);

      current_plan = {
        plan_id: plan.plan_id,
        version: plan.revision,
        steps: steps.map((s) => ({
          step_id: s.step_id,
          description: s.description,
          status: s.status,
          assigned_to: s.assigned_to,
        })),
      };
    }

    return { ...incidentSummary(row), timeline, current_plan };
  }
}

function operatorPlanProjection(body: Record<string, unknown>): IncidentDetailRow["current_plan"] {
  const planId = body.plan_id;
  const revision = body.revision;
  const rawSteps = body.steps;
  if (typeof planId !== "string" || typeof revision !== "number" || !Array.isArray(rawSteps)) return null;

  return {
    plan_id: planId,
    version: revision,
    steps: rawSteps.flatMap((raw) => {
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

type IncidentProjection = Omit<IncidentSummaryRow, "days_until_need" | "p_on_time" | "confidence" | "synthetic"> & {
  project_name: string;
};

function incidentSummary({ project_name, ...row }: IncidentProjection): IncidentSummaryRow {
  const today = new Date().toISOString().slice(0, 10);
  return {
    ...row,
    synthetic: project_name.endsWith(" (SANDBOX)"),
    days_until_need: (Date.parse(row.need_date) - Date.parse(today)) / 86_400_000,
    p_on_time: null,
    confidence: "ABSTAINED",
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
