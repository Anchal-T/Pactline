import { and, desc, eq, gt, isNull, lte } from "drizzle-orm";
import type { IncidentId, IncidentSeverity } from "@pactline/domain";
import type { DB } from "../client.js";
import {
  approvals, domainEvents, incidents, subjectRevisions,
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
  recent_events: { event_id: string; type: string; occurred_at: string; summary: string; tainted_fields: string[] }[];
}

/** Read-only Postgres projection consumed by OperatorDecider. Missing revisions stay absent. */
export class PostgresPipelineWorld {
  constructor(private readonly db: DB) {}

  async view(incident: IncidentInput, now: Date): Promise<IncidentView> {
    const [row] = await this.db.select().from(incidents).where(eq(incidents.id, incident.id)).limit(1);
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
    const grants = await this.db.select().from(approvals).where(and(
      eq(approvals.subjectId, subjectId), eq(approvals.outcome, "GRANTED"),
      lte(approvals.grantedAt, now), gt(approvals.expiresAt, now), isNull(approvals.invalidatedAt),
    ));
    const approval = grants.find((g) => g.expiresAt && g.expiresAt > now &&
      g.requirementRev === (pins.requirement_rev ?? null) && g.configRev === (pins.config_rev ?? null) &&
      g.offerRev === (pins.offer_rev ?? null) && g.planRev === (pins.plan_rev ?? null) &&
      g.scheduleRev === (pins.schedule_rev ?? null));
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
      ...(approval ? { approval_id: approval.id } : {}),
      recent_events: events.reverse().map((e) => ({
        event_id: e.eventId, type: e.type, occurred_at: e.occurredAt.toISOString(),
        summary: `${e.type} event received`,
        tainted_fields: e.taintedFields,
      })),
    };
  }
}
