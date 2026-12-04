import { SourceRefSchema, type ActivityId, type SourceRef } from "@pactline/domain";
import type { ActualFinish, ActivityDistribution, ForecastFinish, ScheduleNetwork } from "@pactline/schedule-engine";
import { z } from "zod";

const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9:._~-]*$/);
const date = z.string().date();
const kind = z.enum(["EXPEDITE_ORIGINAL", "SUBSTITUTE", "SPLIT", "RESEQUENCE", "TEMPORARY_BRIDGE"]);
const role = z.enum(["ENGINEER_OF_RECORD", "PROCUREMENT_MANAGER", "PROJECT_MANAGER"]);
const days = z.number().int().min(0).max(365);
const quantity = z.number().finite().positive().max(999_999_999).refine((value) => Number(value.toFixed(3)) === value);
const currency = z.string().regex(/^[A-Z]{3}$/);
const cost = z.object({ amount_minor: z.number().int().safe(), currency }).strict();
const timing = z.object({ approval_workdays: days, logistics_workdays: days, inspection_workdays: days }).strict();
const lot = z.object({ quantity, offer_id: id.optional() }).strict();
const refs = z.array(z.string());
const probability = z.number().min(0).max(1);
const OptionHintSchema = z.object({
  option_id: id,
  kind,
  // A lot without an offer is fulfilled from the incident's original PO line.
  lots: z.array(lot.extend({
    arrival_estimate: z.object({ date, source: SourceRefSchema }).strict().optional(),
  })).max(8).default([]),
  timing: timing.extend({ source: SourceRefSchema }).optional(),
  delivery_activity_id: id.optional(),
  scenario_rev: id.optional(),
  cost_delta: cost.extend({ source: SourceRefSchema }).optional(),
}).strict();
export type RecoveryOptionHint = z.output<typeof OptionHintSchema>;

export const RecordedRecoveryEstimateSchema = z.object({
  incident_id: id,
  option_id: id,
  kind,
  lots: z.array(lot.extend({ arrival_date: date.optional() })).max(8),
  scenario_rev: id.optional(),
  cost_delta: cost.optional(),
  timing: timing.optional(),
}).strict();
export type RecordedRecoveryEstimate = z.output<typeof RecordedRecoveryEstimateSchema> & { source: SourceRef };

export const PlanRecoveryInputSchema = z.object({
  incident_id: id,
  options_hint: z.array(OptionHintSchema).max(8).default([])
    .refine((options) => new Set(options.map((option) => option.option_id)).size === options.length, "Option IDs must be unique"),
  constraints: z.object({
    budget_ceiling: cost.extend({ amount_minor: z.number().int().nonnegative().safe() }).optional(),
    forbidden_actions: z.array(kind).max(kind.options.length).default([]),
  }).strict().default({}),
}).strict();
export type PlanRecoveryInput = z.input<typeof PlanRecoveryInputSchema>;

const forecast = z.object({
  usable_date_p50: date,
  project_finish_p50: date,
  p_on_time: probability,
}).strict();
const planOption = z.object({
  option_id: id,
  kind,
  lots: z.array(z.object({
    quantity, po_line_id: id.optional(), po_line_rev: z.number().int().positive().optional(),
    offer_id: id.optional(), offer_rev: z.number().int().positive().optional(),
    config_id: id.optional(), config_rev: z.number().int().positive().optional(),
  }).strict()),
  steps: z.array(z.string()),
  prerequisites: z.array(z.string()),
  required_approvals: z.array(role),
  completion_test: z.string(),
  cost_delta: cost.nullable(),
  usable_date_p50: date.nullable(),
  project_finish_p50: date.nullable(),
  p_on_time: probability.nullable(),
  delta_p_on_time: z.number().min(-1).max(1).nullable(),
  blockers: z.array(z.string()),
  risk_notes: z.array(z.string()),
  evidence: refs,
}).strict();
export const RecoveryPlanSchema = z.object({
  incident_id: id,
  target_date: date.nullable(),
  required_usable_date: date.nullable(),
  baseline: forecast.nullable(),
  options: z.array(planOption),
  // `kind` is optional so results recorded before 1.1.0 still parse.
  eliminated: z.array(z.object({ option_id: id, kind: kind.optional(), reasons: z.array(z.string()).min(1), evidence: refs }).strict()),
  frontier: z.array(z.object({ option_id: id, p_on_time: probability, cost_delta: cost }).strict()),
  recommended: id.nullable(),
  explanation: z.object({ text: z.string(), provenance: z.enum(["model", "template_fallback"]) }).strict(),
  rfi_drafts: z.array(z.object({ option_id: id, text: z.string(), evidence: refs }).strict()),
  latency_ms: z.number().nonnegative(),
}).strict();
export type RecoveryPlan = z.output<typeof RecoveryPlanSchema>;

export interface RecoverySchedule {
  revision: string;
  network: ScheduleNetwork;
  forecasts: readonly ForecastFinish[];
  actualFinishes?: readonly ActualFinish[];
  /** Older readers put these activities' actual dates in `forecasts`. */
  completedActivityIds?: readonly ActivityId[];
  distributions: readonly ActivityDistribution[];
  deliveryActivityIds: readonly ActivityId[];
  supplyActivityIds?: readonly ActivityId[];
}

export interface RecoveryContext {
  projectId: string;
  packageId: string;
  timezone: string;
  incidentVersion: number;
  requirementSet: { id: string; revision: number } | null;
  schedule: RecoverySchedule;
  targetDate: string;
  needActivityId: ActivityId;
  requiredUsableDate: string;
  readinessBufferDays: number;
  requiredQuantity: number;
  acceptedQuantity: number;
  original: { poLineId: string; version: number; configId: string | null; forecastArrival: string; availableQuantity: number } | null;
}

export interface RecoveryOffer {
  offerId: string;
  configId: string;
  configRevision: number;
  revision: number;
  quantity: number;
  arrivalDate: string | null;
  quotedAt: string;
  expiresAt: string;
  failedRequirements: readonly string[];
  unknownRequirements: readonly string[];
  source: SourceRef;
  complianceSources: readonly SourceRef[];
}

export interface RecoverySource {
  getContext(incidentId: string): Promise<RecoveryContext | null>;
  getOffer(context: RecoveryContext, offerId: string): Promise<RecoveryOffer | null>;
  getScenario(context: RecoveryContext, revision: string): Promise<RecoverySchedule | null>;
  getEstimate?(referenceId: string): Promise<RecordedRecoveryEstimate | null>;
}
