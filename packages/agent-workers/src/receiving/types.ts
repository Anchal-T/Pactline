import { specialistResultSchema, type SourceRef } from "@pactline/domain";
import { z } from "zod";
import type { NameplateReader } from "./reader.js";

const identifier = z.string().trim().min(1).max(256);
const iso = z.string().datetime({ offset: true });

/** Fields compared against the PO line and the approved configuration. `serial` is checked for presence and uniqueness. */
export const COMPARED_FIELDS = [
  "manufacturer",
  "model",
  "config_reference",
  "impeller_diameter",
  "speed",
  "motor_power",
  "voltage",
  "phases",
  "frequency",
  "efficiency_class",
  "rated_flow",
  "rated_head",
] as const;
export type ComparedField = (typeof COMPARED_FIELDS)[number];
export const NAMEPLATE_FIELDS = [...COMPARED_FIELDS, "serial"] as const;
export type NameplateField = (typeof NAMEPLATE_FIELDS)[number];

/** Canonical unit each numeric field is compared in. */
export const CANONICAL_UNITS = {
  impeller_diameter: "mm",
  speed: "rpm",
  motor_power: "kW",
  voltage: "V",
  phases: "ph",
  frequency: "Hz",
  rated_flow: "m3/h",
  rated_head: "m",
} as const satisfies Partial<Record<ComparedField, string>>;
export type NumericField = keyof typeof CANONICAL_UNITS;

/* ------------------------------------------------------------------ */
/* Model extraction schema: narrow, every value carries a verbatim excerpt. */
/* ------------------------------------------------------------------ */

const excerpt = z.string().min(1).max(300);
const textReading = z.object({ value: z.string().min(1).max(120), excerpt }).strict().nullable();
const numberReading = z.object({ value: z.number().finite(), unit: z.string().max(16), excerpt }).strict().nullable();

export const NameplateExtractionSchema = z.object({
  legible: z.boolean().describe("false when the plate cannot be read at all"),
  manufacturer: textReading,
  model: textReading,
  config_reference: textReading,
  serial: textReading,
  impeller_diameter: numberReading,
  speed: numberReading,
  motor_power: numberReading,
  voltage: numberReading,
  phases: numberReading,
  frequency: numberReading,
  efficiency_class: textReading,
  rated_flow: numberReading,
  rated_head: numberReading,
}).strict();
export type NameplateExtraction = z.output<typeof NameplateExtractionSchema>;

/* ------------------------------------------------------------------ */
/* Input                                                               */
/* ------------------------------------------------------------------ */

export const NameplatePhotoSchema = z.object({
  evidence_ref: identifier,
  uri: z.string().min(1).max(2048),
  content_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  captured_at: iso,
  kind: z.enum(["nameplate", "crate_label"]).default("nameplate"),
  /** https or data: URL of the image, passed to the vision model. */
  image_url: z.string().url().max(8_000_000).optional(),
  /** OCR transcript of the photo. Untrusted: read only as data. */
  transcript: z.string().max(8_000).optional(),
  trust_tier: z.enum(["primary", "synthetic"]).default("primary"),
}).strict();

export const ReceivingInputSchema = z.object({
  po_line_id: identifier,
  units: z.array(z.object({
    unit_id: identifier,
    photos: z.array(NameplatePhotoSchema).min(1).max(6),
  }).strict()).min(1).max(50)
    .refine((units) => new Set(units.map((unit) => unit.unit_id)).size === units.length, { message: "unit_id must be unique" })
    // Each photo is cited by its evidence_ref; one ref on two photos would make a citation point at the wrong image.
    .refine((units) => {
      const refs = units.flatMap((unit) => unit.photos.map((photo) => photo.evidence_ref));
      return new Set(refs).size === refs.length;
    }, { message: "evidence_ref must be unique across all photos" }),
  /** Configuration revision the technical approval pinned. A drifted revision is not verified against. */
  approved_config_rev: z.number().int().positive().optional(),
  case_id: identifier.nullable().optional(),
}).strict();
export type ReceivingInput = z.input<typeof ReceivingInputSchema>;
export type NameplatePhoto = z.output<typeof NameplatePhotoSchema>;

/* ------------------------------------------------------------------ */
/* Expectation loaded from the PO line and the approved configuration. */
/* ------------------------------------------------------------------ */

export interface ExpectedValue {
  /** Numbers are in CANONICAL_UNITS for the field. */
  readonly value: string | number;
  /** Other printed forms of the same text value, e.g. the model with its family prefix. */
  readonly also?: readonly string[];
  /** ref_id of the PO or approved-submittal source in `sources`. */
  readonly source_ref: string;
  /** Required values must be read and match before a unit counts as accepted. */
  readonly required: boolean;
}

export interface ReceivingSnapshot {
  readonly po_line: { readonly id: string; readonly quantity: number; readonly revision: number };
  readonly approved_config: {
    readonly id: string;
    /** The configuration revision the expected values describe. */
    readonly revision: number;
    /** The latest revision an Engineer of Record approval pins and that was not invalidated; null when none does. */
    readonly approved_revision: number | null;
  };
  readonly expected: Readonly<Partial<Record<ComparedField, ExpectedValue>>>;
  readonly sources: readonly SourceRef[];
}

export interface ReceivingDeps {
  readonly load: (poLineId: string) => Promise<ReceivingSnapshot | null>;
  /** Vision extraction. Without one, every photo is unread and nothing is accepted. */
  readonly reader?: NameplateReader;
  /** Independent extraction runs per photo; a field is kept only when all agree. Default 3. */
  readonly runs?: number;
  readonly now?: () => Date;
  readonly runId?: () => string;
}

/* ------------------------------------------------------------------ */
/* Result                                                              */
/* ------------------------------------------------------------------ */

export const MatchVerdictSchema = z.enum(["MATCH", "MISMATCH", "UNKNOWN"]);
export type MatchVerdict = z.infer<typeof MatchVerdictSchema>;
export const DispositionSchema = z.enum(["ACCEPT", "HOLD", "REJECT"]);
export type Disposition = z.infer<typeof DispositionSchema>;

export const UNKNOWN_REASONS = [
  "NOT_READ",
  "RUNS_DISAGREE",
  "UNSUPPORTED_EXCERPT",
  "PHOTOS_CONFLICT",
  "UNIT_NOT_CONVERTIBLE",
  "PARTIALLY_LEGIBLE",
  /** Same characters as the approved identifier but different spacing: not provably the same model, so a person checks. */
  "IDENTIFIER_FORMAT_DIFFERS",
  "APPROVED_VALUE_MISSING",
  "DUPLICATE_SERIAL",
  "INJECTION_SUSPECTED",
] as const;

const scalar = z.union([z.string(), z.number().finite()]);
const matchSchema = z.object({
  field: z.enum(NAMEPLATE_FIELDS),
  expected: scalar.nullable(),
  observed: scalar.nullable(),
  unit: z.string().optional(),
  verdict: MatchVerdictSchema,
  required: z.boolean(),
  unknown_reason: z.enum(UNKNOWN_REASONS).optional(),
  expected_ref: z.string().nullable(),
  observed_refs: z.array(z.string()),
}).strict();
export type FieldMatch = z.output<typeof matchSchema>;

export const ReceivingResultSchema = z.object({
  po_line_id: z.string(),
  product_config_id: z.string().nullable(),
  approved_config_rev: z.number().int().nullable(),
  units: z.array(z.object({
    unit_id: z.string(),
    nameplate: z.record(z.object({ value: scalar, unit: z.string().optional() }).strict().nullable()),
    matches: z.array(matchSchema),
    identity_established: z.boolean(),
    disposition: DispositionSchema,
    /** Share of fields on which every extraction run of every photo agreed. */
    agreement: z.number().min(0).max(1),
    injection_signals: z.array(z.string()),
    /** Photos read from the image alone: no transcript was scanned for instructions, so the unit cannot be accepted. */
    unscanned_photos: z.array(z.string()),
  }).strict()),
  quantity: z.object({
    required_qty: z.number().nonnegative(),
    inspected_qty: z.number().int().nonnegative(),
    recommended_accepted_qty: z.number().int().nonnegative(),
    shortfall_qty: z.number().nonnegative(),
    closure_blocked: z.boolean(),
  }).strict(),
  disposition_recommendation: DispositionSchema,
  reopen_recommended: z.boolean(),
  latency_ms: z.number().nonnegative(),
}).strict();
export type ReceivingResult = z.output<typeof ReceivingResultSchema>;
export const ReceivingEnvelopeSchema = specialistResultSchema(ReceivingResultSchema);
