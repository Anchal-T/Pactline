import { and, desc, eq, sql } from "drizzle-orm";
import type { IncidentId, IncidentSeverity } from "@pactline/domain";
import type { DB } from "../client.js";
import { currentOperatorApproval } from "./operator-approval.js";
import {
  domainEvents, equipmentPackages, incidents, materialNeeds, poLines, purchaseOrders, subjectRevisions,
} from "../schema/index.js";

interface IncidentInput {
  id: IncidentId;
  status: string;
  owner: string | null;
  next_action: string | null;
  blocker: string | null;
  next_review_at: Date | null;
  accepted_qty: number;
  required_qty: number;
  has_valid_waiver: boolean;
  has_schedule_disposition: boolean;
  has_valid_approval: boolean;
  approval_expired: boolean;
  follow_ups: number;
  failures: number;
}
interface IncidentView {
  severity: IncidentSeverity; project_id: string; package_id: string; po_line_id: string | null;
  subject_id: string; pins: Record<string, string>; approval_id?: string;
  approval_decision?: "REJECTED";
  recent_events: { event_id: string; type: string; occurred_at: string; summary: string; tainted_fields: string[] }[];
  refs?: {
    lead_time: { product_class: "hvac_centrifugal_pump"; order_date?: string; need_by_date: string };
    /** S3: the package's approved requirement set and the configuration on the incident's PO line, when both are recorded. */
    requirement_set_id?: string;
    product_config_id?: string;
  };
}

/** Read-only Postgres projection consumed by OperatorDecider. Missing revisions stay absent. */
export class PostgresPipelineWorld {
  constructor(private readonly db: DB) {}

  async view(incident: IncidentInput, now: Date): Promise<IncidentView> {
    const [row] = await this.db.select({
      severity: incidents.severity,
      projectId: incidents.projectId,
      packageId: incidents.packageId,
      poLineId: incidents.poLineId,
      equipmentType: equipmentPackages.type,
      requirementSetId: equipmentPackages.activeRequirementSetId,
      productConfigId: poLines.productConfigId,
      orderDate: purchaseOrders.releasedOn,
      arrivalNeededBy: sql<string>`(${materialNeeds.requiredUsableDate} - ${materialNeeds.readinessBufferDays})::text`,
    }).from(incidents)
      .innerJoin(equipmentPackages, and(eq(equipmentPackages.id, incidents.packageId), eq(equipmentPackages.projectId, incidents.projectId)))
      .innerJoin(materialNeeds, and(eq(materialNeeds.id, incidents.materialNeedId), eq(materialNeeds.projectId, incidents.projectId)))
      .leftJoin(poLines, and(eq(poLines.id, incidents.poLineId), eq(poLines.packageId, incidents.packageId)))
      .leftJoin(purchaseOrders, and(eq(purchaseOrders.id, poLines.poId), eq(purchaseOrders.projectId, incidents.projectId)))
      .where(eq(incidents.id, incident.id)).limit(1);
    if (!row) throw new Error(`Incident ${incident.id} does not exist`);
    const subjectId = row.poLineId ?? row.packageId;
    const [rev] = await this.db.select().from(subjectRevisions).where(eq(subjectRevisions.subjectId, subjectId)).limit(1);
    const pins = {
      ...(rev?.requirementRev ? { requirement_rev: rev.requirementRev } : {}),
      ...(rev?.configRev ? { config_rev: rev.configRev } : {}),
      ...(rev?.offerRev ? { offer_rev: rev.offerRev } : {}),
      ...(rev?.planRev ? { plan_rev: rev.planRev } : {}),
      ...(rev?.scheduleRev ? { schedule_rev: rev.scheduleRev } : {}),
    };
    const approval = incident.status === "AWAITING_APPROVAL"
      ? await currentOperatorApproval(this.db, incident.id, subjectId, now)
      : null;
    const events = await this.db.select().from(domainEvents)
      .where(and(eq(domainEvents.projectId, row.projectId), eq(domainEvents.subjectId, subjectId)))
      .orderBy(desc(domainEvents.occurredAt)).limit(12);
    return {
      severity: row.severity as IncidentView["severity"],
      project_id: row.projectId,
      package_id: row.packageId,
      po_line_id: row.poLineId,
      subject_id: subjectId,
      pins,
      ...(row.equipmentType === "CENTRIFUGAL_PUMP" ? { refs: { lead_time: {
        product_class: "hvac_centrifugal_pump",
        ...(row.orderDate ? { order_date: row.orderDate } : {}),
        need_by_date: row.arrivalNeededBy,
      }, ...(row.requirementSetId && row.productConfigId
        ? { requirement_set_id: row.requirementSetId, product_config_id: row.productConfigId }
        : {}) } } : {}),
      ...(approval?.outcome === "GRANTED" ? { approval_id: approval.id } : {}),
      ...(approval?.decision === "REJECTED" && approval.outcome === "REJECTED" ? { approval_decision: "REJECTED" as const } : {}),
      recent_events: events.reverse().map((e) => ({
        event_id: e.eventId, type: e.type, occurred_at: e.occurredAt.toISOString(),
        summary: `${e.type} event received`,
        tainted_fields: e.taintedFields,
      })),
    };
  }
}
