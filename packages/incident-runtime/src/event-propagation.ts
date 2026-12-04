/**
 * Event Propagation — Phase 2D completion
 * 
 * Connects normalized events to incident triggers:
 * VendorCommitmentChanged → PO forecast update → impact analysis → incident creation/update
 */

import { VendorCommitmentChangedPayloadSchema, type ActivityId, type IncidentId, type NormalizedEvent } from "@pactline/domain";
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

export interface EventPropagationDeps {
  clock: Clock;
  worldState: WorldStateReader;
  worldStateWriter: WorldStateWriter;
  /**
   * Omit when another component owns incident creation (the runtime's onEvent trigger, which opens or wakes the PO
   * line's incident). Propagation then only records world facts, so one delay can never open two incidents.
   */
  incidents?: IncidentWriter;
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
): Promise<void> {
  // TODO: Implement approval → state transition
  // 1. Load incident referenced in approval
  // 2. Validate approval pins match current incident revisions
  // 3. Transition AWAITING_APPROVAL → EXECUTING
}

/**
 * Handle ShipmentReceived event: transition to VERIFYING
 */
export async function propagateShipmentReceived(
  event: NormalizedEvent,
  deps: EventPropagationDeps,
): Promise<void> {
  // TODO: Implement shipment → VERIFYING transition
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
      case "ApprovalGranted":
        await propagateApprovalGranted(event, deps);
        return { success: true, action: "approval_processed" };
      case "ShipmentReceived":
        await propagateShipmentReceived(event, deps);
        return { success: true, action: "shipment_processed" };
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
