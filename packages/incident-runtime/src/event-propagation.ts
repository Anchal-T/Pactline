/**
 * Event Propagation — Phase 2D completion
 * 
 * Connects normalized events to incident triggers:
 * VendorCommitmentChanged → PO forecast update → impact analysis → incident creation/update
 */

import {
  ApprovalGrantedPayloadSchema,
  ShipmentReceivedPayloadSchema,
  VendorCommitmentChangedPayloadSchema,
  asId,
  type ApprovalId,
  type ActivityId,
  type IncidentId,
  type NormalizedEvent,
  type POLineId,
  type ProjectId,
  type ReceiptId,
} from "@pactline/domain";
import { analyzeDelay, type ImpactAnalysis, type ScheduleNetwork } from "@pactline/schedule-engine";
import type { Clock } from "./clock.js";

export interface POLineForecast {
  po_line_id: string;
  package_id: string;
  material_need_id: string;
  contractual_arrival: string;
  current_forecast_arrival: string;
  required_usable_date: string;
  readiness_buffer_days: number;
}

export interface MaterialNeedContext {
  material_need_id: string;
  package_id: string;
  activity_id: ActivityId;
  required_qty: number;
  required_usable_date: string;
  readiness_buffer_days: number;
}

export interface PropagatedIncident {
  incident_id: IncidentId;
  trigger_event_id: string;
  package_id: string;
  material_need_id: string;
  po_line_id: string | null;
  severity: "CRITICAL" | "WARNING" | "FLOAT_ABSORBED" | "NONE";
  status: "DETECTED" | "INVESTIGATING";
  owner: string;
  next_action: string;
  next_review_at: Date;
  required_qty: number;
  impact_summary: ImpactAnalysis | null;
  cause_hypothesis: string;
}

/**
 * WorldStateReader — Read-only port for fetching current state.
 * Implemented by DB store in production, in-memory fixture in tests.
 */
export interface WorldStateReader {
  getPOLineForecast(poLineId: string): Promise<POLineForecast | null>;
  getActiveNeedIdsForPOLine?(poLineId: string): Promise<string[]>;
  getMaterialNeedContext(materialNeedId: string): Promise<MaterialNeedContext | null>;
  getSchedule(projectId: string): Promise<ScheduleNetwork | null>;
  getActiveIncidentForNeed(materialNeedId: string): Promise<{ id: IncidentId; status: string; version: number } | null>;
}

/**
 * WorldStateWriter — Write port for updating world state (forecasts, commitments).
 */
export interface WorldStateWriter {
  updatePOLineForecast(poLineId: string, newForecastArrival: string, timestamp: Date): Promise<void>;
  recordVendorCommitment(poLineId: string, commitmentDate: string, reason: string | undefined, timestamp: Date): Promise<void>;
}

/**
 * IncidentWriter — Write port for creating/updating incidents.
 */
export interface IncidentWriter {
  createIncident(trigger: PropagatedIncident): Promise<void>;
  updateIncidentSeverity(incidentId: IncidentId, severity: string, impact: ImpactAnalysis | null, version: number): Promise<boolean>;
  reopenIncident(incidentId: IncidentId, reason: string, severity: string, now: Date): Promise<void>;
}

/**
 * Persistence operations for lifecycle events. Implementations must validate and commit each operation
 * atomically with the event ingestion transaction.
 */
export interface IncidentEventLifecycle {
  applyApprovalGrant(input: {
    approval_id: ApprovalId;
    incident_id: IncidentId;
    project_id: ProjectId;
    event_id: string;
    now: Date;
    owner: string;
    next_action: string;
    next_review_at: Date;
  }): Promise<{ applied: boolean; refusal_reason?: string }>;
  recordShipmentReceived(input: {
    incident_id: IncidentId;
    project_id: ProjectId;
    po_line_id: POLineId;
    receipt_id: ReceiptId;
    shipped_qty: number;
    received_qty: number;
    received_at: Date;
    evidence_ref: string | null;
    event_id: string;
    owner: string;
    next_action: string;
    next_review_at: Date;
  }): Promise<void>;
}

export interface EventPropagationDeps {
  clock: Clock;
  worldState: WorldStateReader;
  worldStateWriter: WorldStateWriter;
  /**
   * Omit when another component owns incident creation (the runtime's onEvent trigger, which opens or wakes the PO
   * line's incident). Propagation then only records world facts, so one delay can never open two incidents.
   */
  incidents?: IncidentWriter;
  lifecycle?: IncidentEventLifecycle;
  defaultOwner?: string;
  defaultReviewHours?: number;
}

/**
 * Process VendorCommitmentChanged event:
 * 1. Load PO line and material need context
 * 2. Update forecast arrival date in world state
 * 3. Record vendor commitment history
 * 4. Analyze schedule impact
 * 5. Create or update incident based on severity
 * 
 * NOTE: The DB adapter implementation MUST execute all writes (forecast update,
 * commitment record, incident changes) in a single transaction with the event
 * storage. This ensures atomicity: either all changes commit together, or none do.
 * Failed propagation should roll back the entire transaction, allowing retry on
 * redelivery. See Greptile finding #3.
 */
/**
 * Assess delay severity and required quantity for a VendorCommitmentChanged event against WorldStateReader.
 */
export async function assessDelayFromWorldState(
  event: NormalizedEvent,
  worldState: WorldStateReader,
): Promise<{
  po_line_id: string;
  severity: "CRITICAL" | "WARNING" | "FLOAT_ABSORBED" | "NONE";
  required_qty: number;
  impact: ImpactAnalysis | null;
  forecast: POLineForecast;
  needCtx: MaterialNeedContext;
} | null> {
  if (event.type !== "VendorCommitmentChanged") return null;
  const payload = VendorCommitmentChangedPayloadSchema.parse(event.payload);
  const revisedArrival = new Date(payload.revised_arrival_date);

  const poLineId = event.subject_id;
  const forecast = await worldState.getPOLineForecast(poLineId);
  if (!forecast) return null;

  const needCtx = await worldState.getMaterialNeedContext(forecast.material_need_id);
  if (!needCtx) return null;

  const earliestUsableDate = new Date(revisedArrival);
  earliestUsableDate.setDate(earliestUsableDate.getDate() + needCtx.readiness_buffer_days);

  const requiredUsable = new Date(needCtx.required_usable_date);
  const slipDays = Math.ceil((earliestUsableDate.getTime() - requiredUsable.getTime()) / (1000 * 60 * 60 * 24));

  let impact: ImpactAnalysis | null = null;
  let severity: "CRITICAL" | "WARNING" | "FLOAT_ABSORBED" | "NONE" = "NONE";

  const schedule = await worldState.getSchedule(event.project_id);
  if (schedule && slipDays > 0) {
    const forecastFinish = earliestUsableDate.toISOString().substring(0, 10);
    impact = analyzeDelay(schedule, {
      activityId: needCtx.activity_id,
      forecastFinishDate: forecastFinish,
    });
    severity = impact.impact;
  } else if (slipDays > 0) {
    severity = slipDays > 14 ? "CRITICAL" : slipDays > 7 ? "WARNING" : "FLOAT_ABSORBED";
  }

  return {
    po_line_id: poLineId,
    severity,
    required_qty: needCtx.required_qty,
    impact,
    forecast,
    needCtx,
  };
}

export async function propagateVendorCommitmentChanged(
  event: NormalizedEvent,
  deps: EventPropagationDeps,
): Promise<{ action: "created" | "updated" | "reopened" | "none"; incident_id?: IncidentId; severity?: string }> {
  if (event.type !== "VendorCommitmentChanged") {
    throw new Error(`Expected VendorCommitmentChanged, got ${event.type}`);
  }

  const payload = VendorCommitmentChangedPayloadSchema.parse(event.payload);
  const now = deps.clock.now();

  // 1. Load PO line and material need
  const poLineId = event.subject_id;
  const forecast = await deps.worldState.getPOLineForecast(poLineId);
  if (!forecast) {
    console.warn(`[EventPropagation] PO line ${poLineId} not found, skipping`);
    return { action: "none" };
  }

  const needCtx = await deps.worldState.getMaterialNeedContext(forecast.material_need_id);
  if (!needCtx) {
    console.warn(`[EventPropagation] Material need ${forecast.material_need_id} not found, skipping`);
    return { action: "none" };
  }

  // 2. Update PO forecast and record commitment history (Finding #4: persist revised forecast)
  await deps.worldStateWriter.updatePOLineForecast(poLineId, payload.revised_arrival_date, now);
  await deps.worldStateWriter.recordVendorCommitment(poLineId, payload.revised_arrival_date, payload.reason, now);
  if (!deps.incidents) return { action: "none" };
  const incidents = deps.incidents;

  const needIds = (await deps.worldState.getActiveNeedIdsForPOLine?.(poLineId)) ?? [forecast.material_need_id];
  const uniqueNeedIds = [...new Set(needIds)];
  const revisedArrival = new Date(payload.revised_arrival_date);
  const schedule = await deps.worldState.getSchedule(event.project_id);
  const reviewHours = deps.defaultReviewHours ?? 4;
  const owner = deps.defaultOwner ?? "PROCUREMENT_MANAGER";
  const causeHypothesis = payload.reason ?? "Vendor commitment revision";

  let lastResult: { action: "created" | "updated" | "reopened" | "none"; incident_id?: IncidentId; severity?: string } = {
    action: "none",
  };

  for (const activeNeedId of uniqueNeedIds) {
    const activeNeedCtx =
      activeNeedId === needCtx.material_need_id
        ? needCtx
        : await deps.worldState.getMaterialNeedContext(activeNeedId);
    if (!activeNeedCtx) continue;

    const earliestUsableDate = new Date(revisedArrival);
    earliestUsableDate.setDate(earliestUsableDate.getDate() + activeNeedCtx.readiness_buffer_days);
    const requiredUsable = new Date(activeNeedCtx.required_usable_date);
    const slipDays = Math.ceil((earliestUsableDate.getTime() - requiredUsable.getTime()) / (1000 * 60 * 60 * 24));

    let impact: ImpactAnalysis | null = null;
    let severity: "CRITICAL" | "WARNING" | "FLOAT_ABSORBED" | "NONE" = "NONE";
    if (schedule && slipDays > 0) {
      const forecastFinish = earliestUsableDate.toISOString().substring(0, 10);
      impact = analyzeDelay(schedule, {
        activityId: activeNeedCtx.activity_id,
        forecastFinishDate: forecastFinish,
      });
      severity = impact.impact;
    } else if (slipDays > 0) {
      severity = slipDays > 14 ? "CRITICAL" : slipDays > 7 ? "WARNING" : "FLOAT_ABSORBED";
    }

    const existing = await deps.worldState.getActiveIncidentForNeed(activeNeedCtx.material_need_id);

    if (!existing) {
      if (severity === "NONE") continue;

      const incidentId = `inc-${activeNeedCtx.material_need_id}-${Date.now()}` as IncidentId;
      const trigger: PropagatedIncident = {
        incident_id: incidentId,
        trigger_event_id: event.event_id,
        package_id: activeNeedCtx.package_id,
        material_need_id: activeNeedCtx.material_need_id,
        po_line_id: poLineId,
        severity,
        status: severity === "CRITICAL" ? "INVESTIGATING" : "DETECTED",
        owner,
        next_action: severity === "CRITICAL"
          ? "Assess delivery risk and investigate root cause"
          : "Monitor and assess impact",
        next_review_at: new Date(now.getTime() + reviewHours * 3600 * 1000),
        required_qty: activeNeedCtx.required_qty,
        impact_summary: impact,
        cause_hypothesis: causeHypothesis,
      };

      await incidents.createIncident(trigger);
      lastResult = { action: "created", incident_id: incidentId, severity };
      continue;
    }

    if (existing.status === "CLOSED") {
      await incidents.reopenIncident(
        existing.id,
        `Vendor forecast revised again: ${causeHypothesis}`,
        severity,
        now,
      );
      lastResult = { action: "reopened", incident_id: existing.id, severity };
      continue;
    }

    if (existing.status === "MITIGATED" && severity === "CRITICAL") {
      await incidents.reopenIncident(
        existing.id,
        `New critical delay detected: ${causeHypothesis}`,
        severity,
        now,
      );
      lastResult = { action: "reopened", incident_id: existing.id, severity };
      continue;
    }

    const updated = await incidents.updateIncidentSeverity(
      existing.id,
      severity,
      impact,
      existing.version,
    );
    lastResult = {
      action: updated ? "updated" : "none",
      incident_id: existing.id,
      severity,
    };
  }

  return lastResult;
}

/**
 * Handle ApprovalGranted event: transition incident to next state
 */
export async function propagateApprovalGranted(
  event: NormalizedEvent,
  deps: EventPropagationDeps,
): Promise<{ action: "approval_applied" | "approval_refused"; incident_id: IncidentId; error?: string }> {
  const payload = ApprovalGrantedPayloadSchema.parse(event.payload);
  if (event.subject_type !== "Approval" || event.subject_id !== payload.approval_id) {
    throw new Error(`Approval event subject ${event.subject_type}:${event.subject_id} does not match approval ${payload.approval_id}`);
  }

  const incidentId = referencedIncidentId(payload.incident_id, event);
  const lifecycle = requireLifecycle(deps, event.type);
  const now = deps.clock.now();
  const result = await lifecycle.applyApprovalGrant({
    approval_id: asId<ApprovalId>(payload.approval_id),
    incident_id: incidentId,
    project_id: asId<ProjectId>(event.project_id),
    event_id: event.event_id,
    now,
    owner: deps.defaultOwner ?? "PROCUREMENT_MANAGER",
    next_action: "Execute the approved recovery actions",
    next_review_at: new Date(now.getTime() + (deps.defaultReviewHours ?? 4) * 3_600_000),
  });

  if (!result.applied) {
    const reason = result.refusal_reason ?? "Approval is stale or invalid";
    console.warn(`[EventPropagation] Approval ${payload.approval_id} refused for incident ${incidentId}: ${reason}`);
    return { action: "approval_refused", incident_id: incidentId, error: reason };
  }

  return { action: "approval_applied", incident_id: incidentId };
}

/**
 * Handle ShipmentReceived event: transition to VERIFYING
 */
export async function propagateShipmentReceived(
  event: NormalizedEvent,
  deps: EventPropagationDeps,
): Promise<{ action: "shipment_recorded"; incident_id: IncidentId }> {
  const payload = ShipmentReceivedPayloadSchema.parse(event.payload);
  if (event.subject_type !== "POLine" || event.subject_id !== payload.po_line_id) {
    throw new Error(`Shipment PO line ${payload.po_line_id} does not match event subject ${event.subject_type}:${event.subject_id}`);
  }

  const incidentId = referencedIncidentId(payload.incident_id, event);
  const lifecycle = requireLifecycle(deps, event.type);
  const now = deps.clock.now();
  await lifecycle.recordShipmentReceived({
    incident_id: incidentId,
    project_id: asId<ProjectId>(event.project_id),
    po_line_id: asId<POLineId>(payload.po_line_id),
    receipt_id: asId<ReceiptId>(payload.receipt_id ?? event.event_id),
    // `quantity` is the legacy whole-shipment quantity. Prefer the separate values when supplied.
    shipped_qty: payload.shipped_qty ?? payload.quantity,
    received_qty: payload.received_qty ?? payload.quantity,
    received_at: event.occurred_at,
    evidence_ref: event.evidence_ref,
    event_id: event.event_id,
    owner: deps.defaultOwner ?? "PROCUREMENT_MANAGER",
    next_action: "Verify the received equipment and record accepted quantity",
    next_review_at: new Date(now.getTime() + (deps.defaultReviewHours ?? 4) * 3_600_000),
  });

  return { action: "shipment_recorded", incident_id: incidentId };
}

function referencedIncidentId(payloadIncidentId: string | undefined, event: NormalizedEvent): IncidentId {
  if (payloadIncidentId && event.correlation_id && payloadIncidentId !== event.correlation_id) {
    throw new Error(`Incident reference ${payloadIncidentId} does not match event correlation ${event.correlation_id}`);
  }
  const incidentId = payloadIncidentId ?? event.correlation_id;
  if (!incidentId) throw new Error(`${event.type} requires an incident_id or correlation_id`);
  return asId<IncidentId>(incidentId);
}

function requireLifecycle(deps: EventPropagationDeps, type: string): IncidentEventLifecycle {
  if (!deps.lifecycle) throw new Error(`${type} propagation requires incident lifecycle storage`);
  return deps.lifecycle;
}

/**
 * Main event propagation dispatcher
 */
export async function propagateEvent(
  event: NormalizedEvent,
  deps: EventPropagationDeps,
): Promise<{ success: boolean; action?: string; incident_id?: IncidentId; error?: string }> {
  try {
    switch (event.type) {
      case "VendorCommitmentChanged": {
        const result = await propagateVendorCommitmentChanged(event, deps);
        return { success: true, ...result };
      }
      case "ApprovalGranted": {
        const result = await propagateApprovalGranted(event, deps);
        return { success: true, ...result };
      }
      case "ShipmentReceived": {
        const result = await propagateShipmentReceived(event, deps);
        return { success: true, ...result };
      }
      default:
        // Event type not yet handled, log and continue
        console.info(`[EventPropagation] Event type ${event.type} not yet implemented`);
        return { success: true, action: "not_implemented" };
    }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
