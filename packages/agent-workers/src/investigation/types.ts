// S2 Investigation — shared contract (docs/03 S2). Deterministic core, extractor and specialist all build on these.
import { z } from "zod";
import { ConfidenceTierSchema } from "@pactline/domain";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const isoInstant = z.string().datetime({ offset: true });

export const COMMITMENT_KINDS = ["CONTRACTUAL", "ACKNOWLEDGMENT", "FORECAST", "ESTIMATE"] as const;
export const TAINT_STATUSES = ["untrusted", "verified", "derived"] as const;

/**
 * One row of append-only `vendor_commitments` history. Bi-temporal:
 * - valid time  = `observed_at` (when the vendor stated it),
 * - record time = `recorded_at` (when Pactline learned it; the row's `created_at`).
 */
export const CommitmentRecordSchema = z
  .object({
    id: z.string().min(1),
    po_line_id: z.string().min(1),
    commitment_kind: z.enum(COMMITMENT_KINDS),
    promised_arrival_date: isoDate,
    observed_at: isoInstant,
    recorded_at: isoInstant,
    source: z.string().min(1),
    source_event_id: z.string().min(1).nullable(),
    source_version: z.number().int().nonnegative().nullable(),
    evidence_ref: z.string().min(1).nullable(),
    taint_status: z.enum(TAINT_STATUSES),
  })
  .strict();
export type CommitmentRecord = z.infer<typeof CommitmentRecordSchema>;

/** A closed delivery for the same vendor: the promise in force at order time vs. when it actually arrived. */
export const DeliveryOutcomeSchema = z
  .object({
    po_line_id: z.string().min(1),
    vendor_id: z.string().min(1),
    ordered_at: isoDate,
    promised_arrival_date: isoDate,
    actual_arrival_date: isoDate,
    evidence_ref: z.string().min(1).nullable(),
  })
  .strict();
export type DeliveryOutcome = z.infer<typeof DeliveryOutcomeSchema>;

/** Closed set of reasons a vendor email may give. Anything else maps to OTHER; no reason given maps to UNSTATED. */
export const REASON_CODES = [
  "MANUFACTURING_BACKLOG",
  "MATERIAL_SHORTAGE",
  "LOGISTICS",
  "QUALITY_HOLD",
  "ENGINEERING_CHANGE",
  "FORCE_MAJEURE",
  "OTHER",
  "UNSTATED",
] as const;
export const ReasonCodeSchema = z.enum(REASON_CODES);
export type ReasonCode = z.infer<typeof ReasonCodeSchema>;

/** Narrow quarantine schema for a vendor email. Never free text to the operator. */
export const VendorEmailExtractionSchema = z
  .object({
    ship_date: isoDate.nullable(),
    po_ref: z.string().min(1).max(64).nullable(),
    reason_code: ReasonCodeSchema,
  })
  .strict()
  .describe("vendor_email_extraction");
export type VendorEmailExtraction = z.infer<typeof VendorEmailExtractionSchema>;

/** A fact with both time axes: what was true when (valid), and when we learned it (recorded). */
export const FactSchema = z
  .object({
    fact_id: z.string().min(1),
    claim_key: z.string().min(1),
    value: z.unknown(),
    valid_from: isoInstant,
    valid_to: isoInstant.nullable(),
    recorded_at: isoInstant,
    source: z.string().min(1),
    refs: z.array(z.string().min(1)),
    trust: z.enum(TAINT_STATUSES),
  })
  .strict();
export type Fact = z.infer<typeof FactSchema>;

export const HYPOTHESIS_LABELS = ["SUPPORTED", "POSSIBLE", "UNSUPPORTED"] as const;

export const HypothesisSchema = z
  .object({
    statement: z.string().min(1),
    label: z.enum(HYPOTHESIS_LABELS),
    /** Never above PROBABLE without a primary (verified) source. CERTAIN is never produced by S2. */
    confidence: ConfidenceTierSchema,
    supporting_refs: z.array(z.string().min(1)),
    contradicting_refs: z.array(z.string().min(1)),
  })
  .strict();
export type Hypothesis = z.infer<typeof HypothesisSchema>;

export const InvestigationResultSchema = z
  .object({
    po_line_id: z.string().min(1),
    as_of: isoInstant,
    confirmed_facts: z.array(FactSchema),
    current_commitment: CommitmentRecordSchema.nullable(),
    belief_changes: z.array(
      z
        .object({
          from_date: isoDate.nullable(),
          to_date: isoDate,
          slip_days: z.number().int().nullable(),
          learned_at: isoInstant,
          commitment_id: z.string().min(1),
        })
        .strict(),
    ),
    stale_commitments: z.array(z.object({ commitment_id: z.string().min(1), reason: z.string().min(1) }).strict()),
    out_of_order: z.array(z.object({ commitment_id: z.string().min(1), superseded_by: z.string().min(1) }).strict()),
    freshness: z.array(z.object({ source: z.string().min(1), score: z.number().min(0).max(1), age_days: z.number().nonnegative() }).strict()),
    hypotheses: z.array(HypothesisSchema),
    conflicts: z.array(z.object({ claim_key: z.string().min(1), values: z.array(z.unknown()).min(2), refs: z.array(z.string().min(1)) }).strict()),
    missing_evidence: z.array(z.string().min(1)),
    next_questions: z.array(
      z.object({ to_role: z.enum(["VENDOR", "PROCUREMENT_MANAGER", "PROJECT_MANAGER"]), question: z.string().min(1) }).strict(),
    ),
    vendor_reliability: z
      .object({
        /** Share of closed deliveries that arrived after the promise. Null when n = 0. */
        promise_vs_actual_slip_ratio: z.number().min(0).max(1).nullable(),
        mean_slip_days: z.number().nullable(),
        n: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type InvestigationResult = z.infer<typeof InvestigationResultSchema>;
