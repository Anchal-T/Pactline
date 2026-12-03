import { ConfidenceSchema, specialistResultSchema, VerdictSchema, type SourceRef } from "@pactline/domain";
import type { PumpConfiguration, PumpRequirement, RequirementSet } from "@pactline/equipment-module";
import { z } from "zod";
import type { DocumentLayout, SubmittalExtractor } from "../document-pipeline/index.js";

const identifier = z.string().trim().min(1).max(256);

export const complianceInputSchema = z.object({
  requirement_set_id: identifier,
  product_config_id: identifier,
  evidence_refs: z.array(z.string().trim().min(1).max(1024)).max(32).default([]),
  tag: identifier.optional(),
  case_id: identifier.nullable().optional(),
  as_of: z.string().datetime({ offset: true }).optional(),
}).strict();

export type ComplianceInput = z.input<typeof complianceInputSchema>;

const measure = z.union([z.string(), z.number().finite(), z.boolean()]);
const checkSchema = z.object({
  requirement_id: z.string().min(1),
  mandatory: z.boolean(),
  verdict: VerdictSchema,
  measured: measure.optional(),
  required: measure.optional(),
  margin: z.number().finite().optional(),
  unit: z.string().min(1).optional(),
  spec_ref: z.string().min(1).nullable(),
  submittal_ref: z.string().min(1).nullable(),
  submittal_refs: z.array(z.string().min(1)),
  confidence: ConfidenceSchema,
  explanation: z.string().min(1),
}).strict();

export const complianceResultSchema = z.object({
  tag: z.string().min(1),
  requirement_set_id: z.string().min(1),
  product_config_id: z.string().min(1),
  checks: z.array(checkSchema),
  verdict: z.enum(["APPROVE", "APPROVE_AS_NOTED", "REVISE_RESUBMIT", "REJECT"]).nullable(),
  substitution_blocked: z.boolean(),
  markup_items: z.array(z.string()),
}).strict();

export const complianceEnvelopeSchema = specialistResultSchema(complianceResultSchema);

export type ComplianceCheck = z.output<typeof checkSchema>;
export type ComplianceResult = z.output<typeof complianceResultSchema>;

export interface ComplianceSnapshot {
  readonly requirementSet: RequirementSet<PumpRequirement>;
  readonly configuration: PumpConfiguration;
  readonly configRevision: number;
  /** Spec clause sources keyed by the requirement ID. */
  readonly specSources: Readonly<Record<string, SourceRef>>;
  /** Document sources keyed by the configuration's evidence references. */
  readonly submittalSources: Readonly<Record<string, SourceRef>>;
  /** Only layouts the source loader associated with this exact configuration. */
  readonly layouts?: readonly DocumentLayout[];
  /** Explicitly requested documents that could not be associated with a readable layout. */
  readonly unavailableEvidenceRefs?: readonly string[];
  /** Absolute reading error, keyed by requirement ID, in each finding's measured unit. */
  readonly errorBands?: Readonly<Record<string, number>>;
}

export interface ComplianceDeps {
  readonly load: (input: z.output<typeof complianceInputSchema>) => Promise<ComplianceSnapshot | null>;
  readonly extraction?: Pick<SubmittalExtractor, "extractSubmittal">;
  readonly now?: () => Date;
  readonly runId?: () => string;
}
