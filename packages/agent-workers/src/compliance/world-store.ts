import type { EngineeringRepo } from "@pactline/db";
import {
  SourceRefSchema,
  type EvidenceSourceId,
  type ProductConfigId,
  type RequirementId,
  type RequirementSetId,
  type SourceRef,
} from "@pactline/domain";
import { convert, EFFICIENCY_CLASSES, type PumpConfiguration, type PumpRequirement } from "@pactline/equipment-module";
import { z } from "zod";
import type { DocumentLayout } from "../document-pipeline/index.js";
import type { ComplianceSnapshot } from "./types.js";

type EngineeringReader = Pick<EngineeringRepo, "getRequirementSet" | "listRequirements" | "getProductConfiguration" | "getEvidenceSource">;
type RequirementRow = Awaited<ReturnType<EngineeringReader["listRequirements"]>>[number];
type EvidenceRow = NonNullable<Awaited<ReturnType<EngineeringReader["getEvidenceSource"]>>>;
type ConfigurationRow = NonNullable<Awaited<ReturnType<EngineeringReader["getProductConfiguration"]>>>;
type LoadInput = {
  requirement_set_id: string;
  product_config_id: string;
  evidence_refs?: readonly string[];
};

const number = z.number().finite();
const key = z.string().trim().min(1);
const valueSchema = z.union([key, number, z.boolean()]);
const conditionSchema = z.object({ property: key, equals: valueSchema });
const comparisonSchema = z.union([
  z.object({ op: z.enum(["EQ", "GTE", "LTE"]), value: number }),
  z.object({ op: z.literal("RANGE"), min: number, max: number }).refine(({ min, max }) => min <= max),
]);
const typedPredicate = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("NUMERIC"), property: key, unit: z.string(), comparison: comparisonSchema }),
  z.object({ kind: z.literal("STRING_MATCH"), property: key, oneOf: z.array(key).nonempty() }),
  z.object({ kind: z.literal("BOOLEAN"), property: key, expected: z.boolean() }),
  z.object({ kind: z.literal("HEAD_AT_FLOW"), flowM3h: number, minHeadM: number, tolerancePct: number.optional() }),
  z.object({ kind: z.literal("EFFICIENCY_AT_DUTY"), flowM3h: number, minEfficiencyPct: number, basis: z.enum(["PUMP", "WIRE_TO_WATER"]) }),
  z.object({ kind: z.literal("NPSH_MARGIN"), flowM3h: number, npshAvailableM: number, minMarginM: number }),
  z.object({
    kind: z.literal("MOTOR_SUPPLY"),
    phases: number,
    voltageV: number,
    frequencyHz: number,
    minEfficiencyClass: z.enum(EFFICIENCY_CLASSES),
    nonOverloading: z.boolean(),
  }),
]);

type Predicate = z.infer<typeof typedPredicate>;

const legacyPredicate = z.object({
  field: key,
  operator: z.enum(["EQ", "GTE", "LTE"]),
  value: valueSchema,
  unit: z.string().optional(),
});

const conditionsSchema = z.object({
  model: key,
  impellerDiameterMm: number.positive(),
  speedRpm: number.positive(),
  fluid: key,
});
const storedConfiguration = conditionsSchema.extend({
  curve: z.object({
    evidenceRef: key,
    conditions: conditionsSchema,
    points: z.array(z.object({
      flowM3h: number,
      headM: number,
      efficiencyPct: number.optional(),
      npshrM: number.optional(),
      powerKw: number.optional(),
    })),
  }).nullish(),
  motor: z.object({
    evidenceRef: key,
    phases: number.optional(),
    voltageV: number.optional(),
    frequencyHz: number.optional(),
    efficiencyClass: z.enum(EFFICIENCY_CLASSES).optional(),
    efficiencyPct: number.optional(),
    ratedPowerKw: number.optional(),
  }).nullish(),
  attributes: z.record(z.object({ value: valueSchema, unit: z.string().optional(), evidenceRef: key })).optional(),
  error_bands: z.record(number.nonnegative()).optional(),
});
const fixtureConfiguration = z.object({
  model: key,
  impeller_diameter_in: number.positive(),
  curve_speed_rpm: number.positive(),
  curve_fluid: key,
  curve: z.object({
    source_ref: key,
    points: z.array(z.object({
      flow_gpm: number,
      head_ft: number,
      pump_efficiency_pct: number.optional(),
      npshr_ft: number.optional(),
    })),
    estimated_read_error: z.object({
      head_ft: number.nonnegative().optional(),
      efficiency_percentage_points: number.nonnegative().optional(),
      npshr_ft: number.nonnegative().optional(),
    }).optional(),
  }).nullish(),
});

const coordinate = number.min(0).max(1);
const documentLayout = z.object({
  doc_id: key,
  metadata: z.object({
    doc_id: key,
    kind: z.enum(["curve", "submittal", "datasheet"]),
    filename: key,
    content_hash: z.string().regex(/^(sha256:)?[0-9a-f]{64}$/),
    uploaded_at: z.string().datetime({ offset: true }),
    page_count: z.number().int().positive(),
    size_bytes: z.number().int().nonnegative(),
    mime_type: key,
  }),
  blocks: z.array(z.object({
    page: z.number().int().positive(),
    bbox: z.object({ x0: coordinate, y0: coordinate, x1: coordinate, y1: coordinate })
      .refine(({ x0, y0, x1, y1 }) => x0 < x1 && y0 < y1),
    text: z.string().max(16_384),
  })).max(10_000),
  full_text: z.string().max(200_000),
});

function legacyRule(predicate: unknown, duty: Record<string, unknown> | null): Predicate | undefined {
  const parsed = legacyPredicate.safeParse(predicate);
  if (!parsed.success) return;
  const { field, operator, value, unit } = parsed.data;
  if (typeof value === "number") {
    const flowM3h = typeof duty?.flow_gpm === "number" ? convert(duty.flow_gpm, "gpm", "m3/h") : undefined;
    if (field === "head_at_duty" || field === "pump_efficiency_at_duty") {
      if (operator !== "GTE" || flowM3h === undefined || !Number.isFinite(flowM3h)) return;
      if (field === "pump_efficiency_at_duty") {
        if (unit === "%") return { kind: "EFFICIENCY_AT_DUTY", flowM3h, minEfficiencyPct: value, basis: "PUMP" };
        return;
      }
      const minHeadM = unit === undefined ? undefined : convert(value, unit, "m");
      if (minHeadM !== undefined) return { kind: "HEAD_AT_FLOW", flowM3h, minHeadM };
      return;
    }
    return { kind: "NUMERIC", property: field, unit: unit ?? "", comparison: { op: operator, value } };
  }
  if (operator !== "EQ") return;
  return typeof value === "boolean"
    ? { kind: "BOOLEAN", property: field, expected: value }
    : { kind: "STRING_MATCH", property: field, oneOf: [value] };
}

function readRule(row: RequirementRow, duty: Record<string, unknown> | null, source?: SourceRef): PumpRequirement {
  const parsed = typedPredicate.safeParse({ kind: row.kind, ...row.predicate });
  const condition = conditionSchema.safeParse(row.appliesWhen);
  const predicate = parsed.success ? parsed.data : legacyRule(row.predicate, duty);
  return {
    // Keep untranslatable requirements visible as UNKNOWN.
    ...(predicate && (row.appliesWhen === null || condition.success)
      ? predicate
      : { kind: "NUMERIC", property: row.code, unit: "", comparison: { op: "EQ", value: Number.NaN } }),
    id: row.id as RequirementId,
    mandatory: row.mandatory,
    source: { document: source?.uri ?? "", section: source?.locator.section ?? row.code },
    appliesWhen: condition.success ? condition.data : undefined,
  };
}

function unprefixedHash(hash?: string | null): string | undefined {
  return hash?.replace(/^sha256:/, "");
}

function sourceFromRow(row: EvidenceRow, id: string): SourceRef | undefined {
  const parsed = SourceRefSchema.safeParse({
    ref_id: id,
    kind: row.kind,
    uri: row.uri,
    title: row.title ?? row.documentName,
    publisher: row.publisher ?? undefined,
    retrieved_at: row.retrievedAt?.toISOString(),
    expires_at: row.expiresAt?.toISOString(),
    content_hash: row.contentHash ? `sha256:${unprefixedHash(row.contentHash)}` : undefined,
    locator: row.locator,
    excerpt: row.metadata?.excerpt,
    trust_tier: row.trustTier,
  });
  return parsed.success ? parsed.data : undefined;
}

function sourceId(reference: unknown): string | undefined {
  if (typeof reference === "string") return reference;
  const parsed = SourceRefSchema.safeParse(reference);
  return parsed.success ? parsed.data.ref_id : undefined;
}

async function readEvidence(repo: EngineeringReader, refs: readonly unknown[]) {
  const sources = new Map<string, SourceRef>();
  const rows = new Map<string, EvidenceRow>();
  await Promise.all([...new Set(refs.map(sourceId).filter((id): id is string => Boolean(id)))].map(async (id) => {
    const row = await repo.getEvidenceSource(id as EvidenceSourceId)
      ?? (id.startsWith("doc-") ? null : await repo.getEvidenceSource(`doc-${id}` as EvidenceSourceId));
    if (!row) return;
    rows.set(id, row);
    const source = sourceFromRow(row, id);
    if (source) sources.set(id, source);
  }));
  for (const ref of refs) {
    const parsed = SourceRefSchema.safeParse(ref);
    if (parsed.success) sources.set(parsed.data.ref_id, parsed.data);
  }
  return { sources, rows };
}

function readConfiguration(row: ConfigurationRow): {
  configuration: PumpConfiguration;
  errorBands: Record<string, number>;
} | null {
  const identity = { id: row.id as ProductConfigId, manufacturer: row.manufacturer };
  const stored = storedConfiguration.safeParse(row.specs);
  if (stored.success) {
    const { curve, motor, attributes, error_bands, ...conditions } = stored.data;
    return {
      configuration: { ...identity, ...conditions, curve: curve ?? undefined, motor: motor ?? undefined, attributes: attributes ?? {} },
      errorBands: error_bands ?? {},
    };
  }

  const fixture = fixtureConfiguration.safeParse(row.specs);
  if (!fixture.success) return null;
  const data = fixture.data;
  const conditions = {
    model: data.model,
    impellerDiameterMm: convert(data.impeller_diameter_in, "in", "mm")!,
    speedRpm: data.curve_speed_rpm,
    fluid: data.curve_fluid,
  };
  const curve = data.curve && {
    conditions,
    evidenceRef: data.curve.source_ref,
    points: data.curve.points.map((point) => ({
      flowM3h: convert(point.flow_gpm, "gpm", "m3/h")!,
      headM: convert(point.head_ft, "ft", "m")!,
      efficiencyPct: point.pump_efficiency_pct,
      npshrM: point.npshr_ft === undefined ? undefined : convert(point.npshr_ft, "ft", "m"),
    })),
  };
  const noise = data.curve?.estimated_read_error;
  const errorBands: Record<string, number> = {};
  if (noise?.head_ft !== undefined) errorBands["head-at-duty"] = convert(noise.head_ft, "ft", "m")!;
  if (noise?.efficiency_percentage_points !== undefined) errorBands["pump-efficiency-at-duty"] = noise.efficiency_percentage_points;
  if (noise?.npshr_ft !== undefined) errorBands["npsh-margin"] = convert(noise.npshr_ft, "ft", "m")!;
  return { configuration: { ...identity, ...conditions, curve: curve ?? undefined, attributes: {} }, errorBands };
}

function readLayout(row: EvidenceRow): DocumentLayout | undefined {
  const parsed = documentLayout.safeParse(row.metadata?.document_layout);
  if (!parsed.success) return;
  const layout = parsed.data;
  if (layout.doc_id !== row.id || layout.metadata.doc_id !== row.id
      || layout.metadata.kind !== row.kind
      || unprefixedHash(layout.metadata.content_hash) !== unprefixedHash(row.contentHash)
      || layout.blocks.some((block) => block.page > layout.metadata.page_count)) return;
  if (layout.blocks.reduce((length, block) => length + block.text.length + 1, 0) > 200_000) return;
  return {
    ...layout,
    metadata: { ...layout.metadata, content_hash: `sha256:${unprefixedHash(layout.metadata.content_hash)}` },
    source_validity: {
      retrieved_at: row.retrievedAt?.toISOString(),
      expires_at: row.expiresAt?.toISOString(),
    },
    full_text: layout.blocks.map((block) => block.text).join("\n"),
  };
}

/**
 * Fetch the approved revision and exact configuration.
 * A parsed submittal uses evidence metadata.document_layout and pins
 * metadata.product_config_id and metadata.product_config_revision unless already linked by the configuration.
 */
export function createWorldStoreComplianceLoader(repo: () => EngineeringReader) {
  return async (input: LoadInput): Promise<ComplianceSnapshot | null> => {
    const reader = repo();
    const requirementSetId = input.requirement_set_id as RequirementSetId;
    const [set, configRow] = await Promise.all([
      reader.getRequirementSet(requirementSetId),
      reader.getProductConfiguration(input.product_config_id as ProductConfigId),
    ]);
    if (!set || set.status !== "APPROVED" || !set.approvedBy || !set.approvedAt
      || !configRow || configRow.equipmentType !== "CENTRIFUGAL_PUMP") return null;
    const rules = await reader.listRequirements(requirementSetId);
    if (!rules.length) return null;

    const projected = readConfiguration(configRow);
    if (!projected) return null;
    const { configuration, errorBands } = projected;
    const dutyFluid = set.dutyPoint?.fluid;
    const wrongFluid = typeof dutyFluid === "string"
      && dutyFluid.trim().toUpperCase() !== configuration.fluid.trim().toUpperCase();
    const linked = new Set(configRow.sourceRefs.map(sourceId).filter((id): id is string => Boolean(id)));
    const [specEvidence, submittalEvidence] = await Promise.all([
      readEvidence(reader, rules.flatMap((rule) => rule.sourceRefs)),
      readEvidence(reader, [...configRow.sourceRefs, ...(input.evidence_refs ?? [])]),
    ]);
    const specSources: Record<string, SourceRef> = Object.create(null);
    const requirements = rules.map((rule) => {
      const candidates = rule.sourceRefs.flatMap((ref) => {
        const source = specEvidence.sources.get(sourceId(ref) ?? "");
        return source?.kind === "spec_section" ? [source] : [];
      });
      const source = candidates.find((candidate) => candidate.locator.page && candidate.locator.bbox) ?? candidates[0];
      if (source) specSources[rule.id] = source;
      return readRule(rule, set.dutyPoint, source);
    });

    const submittalSources: Record<string, SourceRef> = Object.create(null);
    for (const id of linked) {
      const source = submittalEvidence.sources.get(id);
      if (source) submittalSources[id] = source;
    }
    const layouts = new Map<string, DocumentLayout>();
    const linkedRows = new Set([...linked].flatMap((id) => {
      const row = submittalEvidence.rows.get(id);
      return row ? [row.id] : [];
    }));
    const unavailableEvidenceRefs: string[] = [];
    for (const id of new Set(input.evidence_refs ?? [])) {
      const evidence = submittalEvidence.rows.get(id);
      if (!evidence) {
        unavailableEvidenceRefs.push(id);
        continue;
      }
      const pinnedId = evidence.metadata?.product_config_id;
      const pinnedRevision = evidence.metadata?.product_config_revision;
      const pinsMatch = (pinnedId === undefined || pinnedId === configRow.id)
        && (pinnedRevision === undefined || pinnedRevision === configRow.revision);
      const attached = pinsMatch && (linkedRows.has(evidence.id)
        || (pinnedId === configRow.id && pinnedRevision === configRow.revision));
      const layout = attached ? readLayout(evidence) : undefined;
      if (layout) layouts.set(evidence.id, layout);
      else unavailableEvidenceRefs.push(id);
    }
    return {
      requirementSet: { id: requirementSetId, revision: set.revision, requirements },
      configuration: wrongFluid ? { ...configuration, curve: undefined } : configuration,
      configRevision: configRow.revision,
      specSources,
      submittalSources,
      layouts: [...layouts.values()],
      unavailableEvidenceRefs,
      errorBands,
    };
  };
}
