import { normalizeText, SourceRefSchema, type ModelUsage, type SourceRef } from "@pactline/domain";
import { sha256Hex } from "@pactline/domain/server";
import {
  convert,
  EFFICIENCY_CLASSES,
  type AttributeValue,
  type MotorData,
  type PumpConfiguration,
  type PumpRequirement,
} from "@pactline/equipment-module";
import type { DocumentLayout, SubmittalValue, TextBlock } from "../document-pipeline/index.js";
import { detectInjection } from "../investigation/extraction/injection-detector.js";
import type { ComplianceDeps, ComplianceSnapshot } from "./types.js";

const MOTOR_FIELDS = {
  motor_phases: { key: "phases", type: "number", unit: "" },
  motor_voltage_v: { key: "voltageV", type: "number", unit: "V" },
  motor_frequency_hz: { key: "frequencyHz", type: "number", unit: "Hz" },
  motor_efficiency_class: { key: "efficiencyClass", type: "string" },
  motor_efficiency_pct: { key: "efficiencyPct", type: "number", unit: "%" },
  motor_rated_power_kw: { key: "ratedPowerKw", type: "number", unit: "kW" },
} as const;

interface Field {
  readonly type: "number" | "string" | "boolean";
  readonly unit?: string;
}

interface Projection {
  readonly configuration: PumpConfiguration;
  readonly sources: Map<string, SourceRef[]>;
  readonly conflicts: Map<string, SourceRef[]>;
  readonly unverifiedFields: ReadonlySet<string>;
  readonly identityMismatch: SourceRef[] | null;
  readonly extractionIncomplete: boolean;
  readonly modelUsage: ModelUsage[];
  readonly injection: boolean;
}

export function requirementFields(requirement: PumpRequirement, verdict?: string): string[] {
  const applicable = requirement.appliesWhen ? [requirement.appliesWhen.property] : [];
  if (verdict === "NOT_APPLICABLE") return applicable;
  switch (requirement.kind) {
    case "NUMERIC":
    case "STRING_MATCH":
    case "BOOLEAN":
      return [...applicable, requirement.property];
    case "MOTOR_SUPPLY":
      return [
        ...applicable, "motor_phases", "motor_voltage_v", "motor_frequency_hz", "motor_efficiency_class",
        ...(requirement.nonOverloading ? ["motor_rated_power_kw"] : []),
      ];
    case "EFFICIENCY_AT_DUTY":
      return requirement.basis === "WIRE_TO_WATER" ? [...applicable, "motor_efficiency_pct"] : applicable;
    default:
      return applicable;
  }
}

function fieldTypes(requirements: readonly PumpRequirement[], configuration: PumpConfiguration): Map<string, Field> {
  const types = new Map<string, Field>();
  for (const requirement of requirements) {
    if (requirement.appliesWhen) {
      const { property, equals } = requirement.appliesWhen;
      const type = typeof equals as Field["type"];
      types.set(property, { type, unit: configuration.attributes[property]?.unit });
    }
    switch (requirement.kind) {
      case "NUMERIC":
        types.set(requirement.property, { type: "number", unit: requirement.unit });
        break;
      case "STRING_MATCH":
        types.set(requirement.property, { type: "string" });
        break;
      case "BOOLEAN":
        types.set(requirement.property, { type: "boolean" });
        break;
    }
    for (const field of requirementFields(requirement)) {
      if (!types.has(field) && Object.hasOwn(MOTOR_FIELDS, field)) {
        types.set(field, MOTOR_FIELDS[field as keyof typeof MOTOR_FIELDS]);
      }
    }
  }
  return types;
}

export function locatedSource(value: unknown, kind: "spec" | "submittal", asOf: number): SourceRef | undefined {
  const parsed = SourceRefSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const ref = parsed.data;
  if (kind === "spec" ? ref.kind !== "spec_section" : !["submittal", "curve", "datasheet"].includes(ref.kind)) return undefined;
  const bbox = ref.locator.bbox;
  if (!ref.locator.page || !bbox?.every(Number.isFinite) || !(bbox[0] < bbox[2] && bbox[1] < bbox[3])) return undefined;
  if (Date.parse(ref.retrieved_at) > asOf || (ref.expires_at && Date.parse(ref.expires_at) <= asOf)) return undefined;
  return ref;
}

export function layoutAvailableAt(layout: DocumentLayout, asOf: number): boolean {
  const retrieved = layout.source_validity?.retrieved_at ?? layout.metadata.uploaded_at;
  const expiry = layout.source_validity?.expires_at;
  return Date.parse(retrieved) <= asOf && (expiry === undefined || Date.parse(expiry) > asOf);
}

function boundToken(value: string, excerpt: string, unit: string | undefined, numeric: boolean, block: string): boolean {
  const escaped = (part: string) => normalizeText(part).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const unitToken = unit ? `\\s*${escaped(unit)}` : "";
  const token = new RegExp(
    `(?<![\\p{L}\\p{N}.,+−-])${escaped(value)}${unitToken}(?![\\p{L}\\p{N}]|[.,]\\p{N})`,
    "gu",
  );
  const quoted = normalizeText(excerpt);
  if (!numeric) return token.test(quoted);
  const text = normalizeText(block);
  const quotePositions = [...text.matchAll(new RegExp(escaped(quoted), "gu"))];
  const separator = "(?:[-–—−/±]|\\bto\\b|\\bor\\b)";
  const followingEndpoint = new RegExp(`^\\s*${separator}\\s*[+-]?(?:\\d|\\.\\d)`, "i");
  const precedingEndpoint = new RegExp(`\\d(?:${unitToken})?\\s*${separator}\\s*$`, "i");
  return [...text.matchAll(token)].some((match) => {
    const end = match.index + match[0].length;
    return quotePositions.some((quote) => quote.index <= match.index && quote.index + quote[0].length >= end)
      && !precedingEndpoint.test(text.slice(0, match.index))
      && !followingEndpoint.test(text.slice(end));
  });
}

function readingValue(reading: SubmittalValue, field: Field, layout: DocumentLayout): AttributeValue | undefined {
  const value = reading.value.trim();
  const sources = [reading.source, ...(reading.corroboratingSource ? [reading.corroboratingSource] : [])];
  if (!value || !sources.every((source) => {
    const block = locatedBlock(source, layout);
    return block && boundToken(value, source.excerpt, reading.unit, field.type === "number", block.text);
  })) return undefined;
  switch (field.type) {
    case "number": {
      if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return undefined;
      const unit = reading.unit?.trim() ?? "";
      const target = field.unit ?? "";
      const converted = target === "" && ["phase", "phases", "ph"].includes(unit)
        ? Number(value)
        : convert(Number(value), unit, target);
      return converted !== undefined && Number.isFinite(converted) ? converted : undefined;
    }
    case "boolean":
      if (/^(?:true|yes)$/i.test(value)) return true;
      if (/^(?:false|no)$/i.test(value)) return false;
      return undefined;
    case "string":
      return value;
  }
}

function sameValue(left: AttributeValue, right: AttributeValue): boolean {
  if (typeof left === "number" && typeof right === "number") {
    // Converting equivalent readings through different units can introduce floating-point rounding.
    return Number.isFinite(left) && Number.isFinite(right)
      && Math.abs(left - right) <= 4 * Number.EPSILON * Math.max(Math.abs(left), Math.abs(right));
  }
  return typeof left === "string" && typeof right === "string"
    ? normalizeText(left).toLowerCase() === normalizeText(right).toLowerCase()
    : left === right;
}

function locatedBlock(source: Pick<SubmittalValue["source"], "locator" | "excerpt">, layout: DocumentLayout): TextBlock | undefined {
  const { page, bbox } = source.locator ?? {};
  return layout.blocks.find((block) => block.page === page
    && [block.bbox.x0, block.bbox.y0, block.bbox.x1, block.bbox.y1].every((coordinate, index) => coordinate === bbox?.[index])
    && normalizeText(block.text).includes(normalizeText(source.excerpt)));
}

function parsedSource(value: unknown, layout: DocumentLayout, asOf: number): SourceRef | undefined {
  const source = locatedSource(value, "submittal", asOf);
  if (!source || source.kind !== "submittal" || source.content_hash !== layout.metadata.content_hash
      || source.uri !== `doc://${layout.doc_id}`) return undefined;
  const { page, bbox } = source.locator;
  if (!locatedBlock(source, layout)) return undefined;

  // Separate distinct quoted values on one page while preserving stable references across runs.
  const location = sha256Hex(JSON.stringify([source.content_hash, page, bbox, source.excerpt]));
  return { ...source, ref_id: `${source.ref_id}.${location}` };
}

function verifyReading(reading: SubmittalValue, field: Field, layout: DocumentLayout, asOf: number) {
  const source = parsedSource(reading.source, layout, asOf);
  const corroborating = reading.corroboratingSource && parsedSource(reading.corroboratingSource, layout, asOf);
  const value = readingValue(reading, field, layout);
  if (!source || value === undefined || (reading.corroboratingSource && !corroborating)) return undefined;
  const readingSources = corroborating && corroborating.ref_id !== source.ref_id ? [source, corroborating] : [source];
  return { value, source, readingSources };
}

export async function projectSubmittal(
  snapshot: ComplianceSnapshot,
  extraction: ComplianceDeps["extraction"],
  asOf: number,
): Promise<Projection> {
  const { configuration } = snapshot;
  const sources = new Map<string, SourceRef[]>();
  for (const [key, raw] of Object.entries(snapshot.submittalSources)) {
    const source = locatedSource(raw, "submittal", asOf);
    if (source) sources.set(key, [source]);
  }

  const conflicts = new Map<string, SourceRef[]>();
  const unverifiedFields = new Set<string>();
  const modelUsage: ModelUsage[] = [];
  const requestedLayouts = snapshot.layouts ?? [];
  const layouts = requestedLayouts.filter((layout) => layoutAvailableAt(layout, asOf));
  let extractionIncomplete = Boolean(snapshot.unavailableEvidenceRefs?.length) || layouts.length < requestedLayouts.length;
  const injection = layouts.some((layout) => detectInjection(layout.full_text).length > 0);
  const types = fieldTypes(snapshot.requirementSet.requirements, configuration);
  if (injection || !extraction) {
    return { configuration, sources, conflicts, unverifiedFields, identityMismatch: null,
      extractionIncomplete: extractionIncomplete || layouts.length > 0, modelUsage, injection };
  }
  let identityMismatch: SourceRef[] | null = null;

  const identityFields = new Map<string, [AttributeValue, Field]>([
    ["model", [configuration.model, { type: "string" }]],
    ["impeller_mm", [configuration.impellerDiameterMm, { type: "number", unit: "mm" }]],
    ["rpm", [configuration.speedRpm, { type: "number", unit: "rpm" }]],
    ["fluid", [configuration.fluid, { type: "string" }]],
  ]);
  const markUnverified = (field: string) => {
    if (identityFields.has(field)) extractionIncomplete = true;
    if (types.has(field)) unverifiedFields.add(field);
  };
  const attributes = new Map(Object.entries(configuration.attributes));
  const storedMotor = configuration.motor && sources.has(configuration.motor.evidenceRef) ? configuration.motor : undefined;
  const motor: { -readonly [K in keyof MotorData]: MotorData[K] } = { ...storedMotor, evidenceRef: "" };
  const motorSources = new Map<string, SourceRef>();
  if (storedMotor) {
    for (const source of sources.get(storedMotor.evidenceRef) ?? []) motorSources.set(source.ref_id, source);
  }
  const requested = [...new Set([...types.keys(), ...identityFields.keys()])].sort();
  for (const layout of layouts) {
    if (!layout.blocks.some((block) => block.text.trim())) {
      extractionIncomplete = true;
      continue;
    }
    const output = await extraction.extractSubmittal(layout, requested).catch(() => null);
    if (output) modelUsage.push(...output.model_usage);
    if (!output || output.incomplete) {
      extractionIncomplete = true;
      continue;
    }
    for (const field of output.unverified_fields ?? []) markUnverified(field);
    const identitySources: SourceRef[] = [];
    for (const reading of output.values) {
      const identity = identityFields.get(reading.field);
      if (!identity) continue;
      const [expected, field] = identity;
      const verified = verifyReading(reading, field, layout, asOf);
      if (!verified) markUnverified(reading.field);
      else if (!sameValue(verified.value, expected)) identitySources.push(...verified.readingSources);
    }
    for (const conflict of output.conflicts) {
      if (!identityFields.has(conflict.field)) continue;
      const refs = (conflict.sources ?? []).flatMap((ref) => parsedSource(ref, layout, asOf) ?? []);
      if (!refs.length) markUnverified(conflict.field);
      identitySources.push(...refs);
    }
    if (identitySources.length) {
      identityMismatch = [...(identityMismatch ?? []), ...identitySources];
      continue;
    }
    const recordConflict = (field: string, refs: SourceRef[]) =>
      conflicts.set(field, [...(conflicts.get(field) ?? []), ...refs]);
    for (const conflict of output.conflicts) {
      if (!types.has(conflict.field)) continue;
      recordConflict(conflict.field, (conflict.sources ?? []).flatMap((ref) => parsedSource(ref, layout, asOf) ?? []));
    }
    for (const reading of output.values) {
      const field = types.get(reading.field);
      if (!field) continue;
      const verified = verifyReading(reading, field, layout, asOf);
      if (!verified) {
        markUnverified(reading.field);
        continue;
      }
      const { source, value, readingSources } = verified;
      const prior = attributes.get(reading.field);
      const priorRefs = prior ? sources.get(prior.evidenceRef) : undefined;
      const comparablePrior = field.type === "number" && typeof prior?.value === "number"
        ? convert(prior.value, prior.unit ?? "", field.unit ?? "")
        : prior?.value;
      const motorField = Object.hasOwn(MOTOR_FIELDS, reading.field) ? MOTOR_FIELDS[reading.field as keyof typeof MOTOR_FIELDS] : undefined;
      const priorMotor = motorField ? motor[motorField.key] : undefined;
      const nextMotor = motorField ? readingValue(reading, motorField, layout) : undefined;
      if ((priorRefs && comparablePrior === undefined) || (motorField && nextMotor === undefined)) {
        markUnverified(reading.field);
        continue;
      }
      if ((priorRefs && comparablePrior !== undefined && !sameValue(value, comparablePrior))
          || (priorMotor !== undefined && nextMotor !== undefined && !sameValue(nextMotor, priorMotor))) {
        recordConflict(reading.field, [...readingSources, ...(priorRefs ?? []), ...motorSources.values()]);
        continue;
      }
      if (motorField && nextMotor !== undefined) {
        if (!setMotorField(motor, motorField.key, nextMotor)) {
          markUnverified(reading.field);
          continue;
        }
        for (const ref of readingSources) motorSources.set(ref.ref_id, ref);
      }
      sources.set(source.ref_id, [...readingSources, ...(priorRefs ?? [])]);
      attributes.set(reading.field, { value, unit: field.unit, evidenceRef: source.ref_id });
    }
  }

  let evidencedMotor = configuration.motor;
  if (motorSources.size) {
    motor.evidenceRef = "compliance.extracted_motor";
    sources.set(motor.evidenceRef, [...motorSources.values()]);
    evidencedMotor = motor;
  }
  return {
    configuration: { ...configuration, attributes: Object.fromEntries(attributes), motor: evidencedMotor },
    sources,
    conflicts,
    unverifiedFields,
    identityMismatch,
    extractionIncomplete,
    modelUsage,
    injection,
  };
}

function setMotorField(
  motor: { -readonly [K in keyof MotorData]: MotorData[K] },
  key: (typeof MOTOR_FIELDS)[keyof typeof MOTOR_FIELDS]["key"],
  value: AttributeValue,
): boolean {
  if (key === "efficiencyClass") {
    const efficiency = EFFICIENCY_CLASSES.find((candidate) => candidate === String(value).toUpperCase());
    if (!efficiency) return false;
    motor[key] = efficiency;
  } else {
    if (typeof value !== "number") return false;
    motor[key] = value;
  }
  return true;
}
