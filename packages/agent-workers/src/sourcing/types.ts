import { VerdictSchema, type SourceRef } from "@pactline/domain";
import { z } from "zod";
import { complianceEnvelopeSchema } from "../compliance/types.js";
import type { ComplianceSnapshot } from "../compliance/types.js";

const id = z.string().trim().min(1).max(256);
const positive = z.number().finite().positive();

export const FindEquivalentsInputSchema = z.object({
  project_id: id,
  requirement_set_id: id,
  /** Catalog configuration ID or a recorded submittal reference pinned to a configuration. */
  basis_of_design: id.optional(),
  quantity: z.number().int().positive().max(100_000),
  location: id.optional(),
  need_by: z.string().date(),
  acceptable_manufacturers: z.array(id).max(50).default([]),
  supplier_ids: z.array(id).max(50).default([]),
  duty: z.object({
    flow_m3h: positive,
    head_m: positive,
    fluid: id.optional(),
    npsha_m: positive.optional(),
    min_npsh_margin_m: z.number().finite().nonnegative().optional(),
  }).strict().refine(({ npsha_m, min_npsh_margin_m }) => (npsha_m === undefined) === (min_npsh_margin_m === undefined), {
    message: "Supply both NPSH available and the required margin to compare NPSH",
  }).optional(),
  constraints: z.object({
    motor_voltage_v: positive.optional(),
    motor_phases: z.number().int().positive().optional(),
    motor_frequency_hz: positive.optional(),
    max_kw: positive.optional(),
    flange: id.optional(),
    footprint_mm: z.object({ length: positive, width: positive }).strict().optional(),
    materials: z.array(id).min(1).max(20).optional(),
  }).strict().default({}),
  max_candidates: z.number().int().positive().max(50).default(10),
  case_id: id.nullable().optional(),
}).strict();

export type FindEquivalentsInput = z.input<typeof FindEquivalentsInputSchema>;
export type FindEquivalentsRequest = z.output<typeof FindEquivalentsInputSchema>;

const timestamp = z.string().datetime({ offset: true });
const offerSchema = z.object({
  offer_id: id,
  offer_revision: z.number().int().positive(),
  supplier_id: id,
  quantity: positive,
  location: z.string().nullable(),
  arrival_date: z.string().date().nullable(),
  lead_time_days: z.number().int().nonnegative().nullable(),
  unit_price: z.string().nullable(),
  currency: z.string(),
  quoted_at: timestamp,
  expires_at: timestamp,
  sandbox: z.boolean(),
  source_ref: id,
  viable: z.boolean(),
  viability_reason: z.string().nullable(),
}).strict();

const fitBreakdownSchema = z.object({
  pass: z.number().int().nonnegative(),
  fail: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  not_applicable: z.number().int().nonnegative(),
}).strict();

const requestedCheckSchema = z.object({
  requirement: z.string(),
  verdict: VerdictSchema,
  explanation: z.string(),
  evidence_refs: z.array(z.string()),
}).strict();

const affinityEstimateSchema = z.object({
  ratio: positive,
  target_head_m: positive,
  estimated_flow_m3h: positive,
  estimated_head_m: positive,
  estimated_power_kw: z.number().finite().nonnegative().nullable(),
  trim_at_catalog_speed_mm: positive,
  speed_at_catalog_trim_rpm: positive,
  source_curve_ref: z.string(),
  requires_manufacturer_and_engineer_verification: z.literal(true),
}).strict();

const identity = { product_config_id: id, manufacturer: z.string(), model: z.string() };
const evaluatedFields = {
  config_revision: z.number().int().positive(),
  fit_score: z.number().min(0).max(100),
  fit_breakdown: fitBreakdownSchema,
  requested_checks: z.array(requestedCheckSchema),
  compliance_preview: complianceEnvelopeSchema,
  affinity_estimate: affinityEstimateSchema.nullable(),
};

const candidateSchema = z.object({
  ...identity,
  ...evaluatedFields,
  impeller_mm: positive,
  rpm: positive,
  performance_at_duty: z.object({
    flow_m3h: positive,
    head_m: z.number().finite(),
    efficiency_pct: z.number().positive().max(100).nullable(),
    npshr_m: z.number().nonnegative().nullable(),
    peak_shaft_power_kw: z.number().nonnegative().nullable(),
    source_curve_ref: z.string(),
  }).strict().nullable(),
  deltas: z.array(z.string()),
  availability: z.object({
    status: z.enum(["RECORDED", "UNKNOWN"]),
    offers: z.array(offerSchema),
    reason: z.string(),
  }).strict(),
}).strict();

const rejectedSchema = z.discriminatedUnion("reason_code", [
  z.object({ ...identity, ...evaluatedFields, reason_code: z.literal("REQUIREMENT_FAIL"), evidence_refs: z.array(z.string()), reason: z.string() }).strict(),
  z.object({ ...identity, reason_code: z.literal("MISSING_SNAPSHOT"), evidence_refs: z.array(z.string()), reason: z.string() }).strict(),
]);

export const EquivalentsResultSchema = z.object({
  requirement_set_id: id,
  requirement_revision: z.number().int().positive().nullable(),
  basis_of_design: id.nullable(),
  candidates: z.array(candidateSchema),
  rejected: z.array(rejectedSchema),
  latency_ms: z.number().nonnegative(),
  model_cost_usd: z.literal(0),
}).strict();

export type EquivalentsResult = z.output<typeof EquivalentsResultSchema>;
export type EvaluatedCandidate = Pick<EquivalentsResult["candidates"][number], keyof typeof evaluatedFields>;
export type RequestedCheck = z.output<typeof requestedCheckSchema>;

export interface DiscoveryOffer {
  id: string;
  revision: number;
  supplierId: string;
  quantity: number;
  location?: string;
  quotedAt: string;
  expiresAt: string;
  arrivalDate: string | null;
  leadTimeDays: number | null;
  unitPrice: string | null;
  currency: string;
  isSandbox: boolean;
  source: SourceRef;
}

export interface DiscoveryCandidate {
  productConfigId: string;
  manufacturer: string;
  model: string;
  snapshot: ComplianceSnapshot | null;
  offers: readonly DiscoveryOffer[];
}

export interface DiscoveryCatalog {
  requirementRevision: number;
  basisProductConfigId?: string;
  candidates: readonly DiscoveryCandidate[];
}

export interface DiscoverySource {
  load(input: FindEquivalentsRequest, now: Date): Promise<DiscoveryCatalog | null>;
}
