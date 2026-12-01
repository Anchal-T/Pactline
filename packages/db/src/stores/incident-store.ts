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
      .innerJoin(t.equipmentPackages, eq(t.incidents.packageId, t.equipmentPackages.id))
      .innerJoin(t.materialNeeds, eq(t.incidents.materialNeedId, t.materialNeeds.id))
      .where(whereClause)
      .orderBy(desc(t.incidents.updatedAt));

    // Calculate days_until_need and p_on_time (mock for now - real calc in Phase 2B)
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return rows.map((row) => {
      const needDate = new Date(row.need_date);
      const diffTime = needDate.getTime() - today.getTime();
      const days_until_need = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      // Mock p_on_time and confidence based on severity (TODO: wire to schedule engine)
      let p_on_time: number | null = null;
      let confidence: string = "MEDIUM";

      if (row.severity === "CRITICAL") {
        p_on_time = 0.23;
        confidence = "HIGH";
      } else if (row.severity === "WARNING") {
        p_on_time = 0.67;
        confidence = "MEDIUM";
      } else if (row.severity === "FLOAT_ABSORBED") {
        p_on_time = 0.89;
        confidence = "HIGH";
      }

      return {
        ...row,
        days_until_need,
        p_on_time,
        confidence,
      };
    });
  }

  /**
   * Get incident detail with timeline.
   */
  async getIncident(incidentId: string): Promise<IncidentDetailRow | null> {
    const rows = await this.db
      .select({
        id: t.incidents.id,
        project_id: t.incidents.projectId,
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

    // Get current recovery plan (if exists)
    const planRows = await this.db
      .select({
        plan_id: t.recoveryPlans.id,
        revision: t.recoveryPlans.revision,
        status: t.recoveryPlans.status,
      })
      .from(t.recoveryPlans)
      .where(eq(t.recoveryPlans.incidentId, incidentId))
      .orderBy(desc(t.recoveryPlans.revision))
      .limit(1);

    let current_plan = null;
    if (planRows.length > 0) {
      const plan = planRows[0]!;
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

    // Calculate derived fields
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const needDate = new Date(row.need_date);
    const diffTime = needDate.getTime() - today.getTime();
    const days_until_need = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    // Mock p_on_time and confidence
    let p_on_time: number | null = null;
    let confidence: string = "MEDIUM";

    if (row.severity === "CRITICAL") {
      p_on_time = 0.23;
      confidence = "HIGH";
    } else if (row.severity === "WARNING") {
      p_on_time = 0.67;
      confidence = "MEDIUM";
    } else if (row.severity === "FLOAT_ABSORBED") {
      p_on_time = 0.89;
      confidence = "HIGH";
    }

    return {
      ...row,
      days_until_need,
      p_on_time,
      confidence,
      timeline,
      current_plan,
    };
  }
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
