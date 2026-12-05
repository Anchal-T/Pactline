// SANDBOX FIXTURE for the compliance matrix (ANC-47). Used when the API runs without a database.
// Inputs come from data/specs/pump-reference.json (public Bell & Gossett and Taco curves and the NPS schedule).
// Every verdict is computed by CentrifugalPumpModule; nothing is hand-written. Criteria with no evidence in the
// reference (pump type, motor data) stay UNKNOWN. Open criteria (NPSH, physical fit, materials, pressure) are
// not in the reference's criteria list, so they are not rows here.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ProductConfigId, RequirementId, RequirementSetId } from "@pactline/domain";
import {
  CentrifugalPumpModule,
  type NumericComparison,
  type PumpConfiguration,
  type PumpRequirement,
  type RequirementSet,
} from "@pactline/equipment-module";
import type { ComplianceMatrixInput, MatrixFinding, MatrixRequirement } from "./routes/compliance.js";

export const SANDBOX_PACKAGE_ID = "pkg-pump-chw-001";
/** Fixed instant for the sandbox findings so the response does not drift with the wall clock. */
const SANDBOX_RECORDED_AT = new Date("2026-12-01T00:00:00Z");
/** The reference fixture carries no configuration revision; every sandbox configuration is revision 1. */
const SANDBOX_REVISION = 1;

const METERS_PER_FOOT = 0.3048;
const MM_PER_INCH = 25.4;
const CUBIC_METERS_PER_HOUR_PER_GPM = 0.22712470704;

const REFERENCE_PATH = fileURLToPath(
  existsSync(new URL("../data/specs/pump-reference.json", import.meta.url))
    ? new URL("../data/specs/pump-reference.json", import.meta.url)
    : new URL("../../../data/specs/pump-reference.json", import.meta.url),
);

interface Criterion {
  id: string;
  mandatory: boolean;
  predicate: { field: string; operator: "EQ" | "GTE" | "LTE"; value: number | string; unit?: string };
  source_refs: string[];
}

interface EvidenceEntry {
  id: string;
  document: string;
  revision?: string;
  locator: string;
  url: string;
}

interface Reference {
  requirements: {
    id: string;
    revision: number;
    package_id: string;
    duty_point: { flow_gpm: number };
    criteria: Criterion[];
  };
  product_configurations: Array<{
    id: string;
    manufacturer: string;
    model: string;
    family: string | null;
    impeller_diameter_in: number;
    curve_speed_rpm: number;
    curve_fluid: string;
    motor: unknown;
    curve: {
      source_ref: string;
      points: Array<{ flow_gpm: number; head_ft: number; pump_efficiency_pct: number; npshr_ft: number }>;
    };
  }>;
  evidence_sources: EvidenceEntry[];
}

const reference = JSON.parse(readFileSync(REFERENCE_PATH, "utf8")) as Reference;

const OPERATOR_SYMBOL = { EQ: "=", GTE: "≥", LTE: "≤" } as const;

const sourceById = (id: string): EvidenceEntry => {
  const source = reference.evidence_sources.find((entry) => entry.id === id);
  if (!source) throw new Error(`Missing pump reference source ${id}`);
  return source;
};

function comparisonFor(operator: "EQ" | "GTE" | "LTE", value: number): NumericComparison {
  switch (operator) {
    case "EQ":
      return { op: "EQ", value };
    case "GTE":
      return { op: "GTE", value };
    case "LTE":
      return { op: "LTE", value };
  }
}

function requirementFor(criterion: Criterion, flowM3h: number): PumpRequirement {
  const { field, operator, value, unit } = criterion.predicate;
  const source = sourceById(criterion.source_refs[0]!);
  const base = {
    id: criterion.id as RequirementId,
    mandatory: criterion.mandatory,
    source: { document: source.document, section: source.locator },
  };
  if (field === "head_at_duty" && typeof value === "number") {
    return { ...base, kind: "HEAD_AT_FLOW", flowM3h, minHeadM: value * METERS_PER_FOOT };
  }
  if (field === "pump_efficiency_at_duty" && typeof value === "number") {
    return { ...base, kind: "EFFICIENCY_AT_DUTY", flowM3h, minEfficiencyPct: value, basis: "PUMP" };
  }
  if (typeof value === "string") {
    return { ...base, kind: "STRING_MATCH", property: field, oneOf: [value] };
  }
  return { ...base, kind: "NUMERIC", property: field, unit: unit ?? "", comparison: comparisonFor(operator, value) };
}

function configurationFor(entry: Reference["product_configurations"][number]): PumpConfiguration {
  const conditions = {
    model: entry.model,
    impellerDiameterMm: entry.impeller_diameter_in * MM_PER_INCH,
    speedRpm: entry.curve_speed_rpm,
    fluid: entry.curve_fluid,
  };
  return {
    id: entry.id as ProductConfigId,
    manufacturer: entry.manufacturer,
    ...conditions,
    curve: {
      conditions,
      evidenceRef: entry.curve.source_ref,
      points: entry.curve.points.map((point) => ({
        flowM3h: point.flow_gpm * CUBIC_METERS_PER_HOUR_PER_GPM,
        headM: point.head_ft * METERS_PER_FOOT,
        efficiencyPct: point.pump_efficiency_pct,
        npshrM: point.npshr_ft * METERS_PER_FOOT,
      })),
    },
    attributes: {},
  };
}

/** The sandbox matrix input for the package, or null when the package is not the sandbox package. */
export function sandboxComplianceInput(packageId: string): ComplianceMatrixInput | null {
  if (packageId !== SANDBOX_PACKAGE_ID || reference.requirements.package_id !== packageId) return null;

  const { criteria } = reference.requirements;
  const flowM3h = reference.requirements.duty_point.flow_gpm * CUBIC_METERS_PER_HOUR_PER_GPM;
  const requirements = criteria.map((criterion) => requirementFor(criterion, flowM3h));
  const requirementSet: RequirementSet<PumpRequirement> = {
    id: reference.requirements.id as RequirementSetId,
    revision: reference.requirements.revision,
    requirements,
  };

  const rows: MatrixRequirement[] = criteria.map((criterion, index) => {
    const { field, operator, value, unit } = criterion.predicate;
    return {
      id: criterion.id,
      code: criterion.id,
      kind: requirements[index]!.kind,
      mandatory: criterion.mandatory,
      target: `${OPERATOR_SYMBOL[operator]} ${value}${unit ? ` ${unit}` : ""}`,
      evidenceNeeded: `Evidence for ${field} is not in the sandbox reference`,
    };
  });

  const findings: MatrixFinding[] = reference.product_configurations.flatMap((entry) => {
    const configuration = configurationFor(entry);
    return CentrifugalPumpModule.evaluate(requirementSet, configuration).findings.map((finding) => ({
      id: `sandbox:${configuration.id}:${finding.requirementId}`,
      requirementId: finding.requirementId,
      productConfigId: configuration.id,
      productConfigRevision: SANDBOX_REVISION,
      requirementSetRevision: requirementSet.revision,
      result: finding.result,
      observed: finding.observed ?? null,
      explanation: finding.explanation,
      evidenceRefs: [...finding.evidenceRefs],
      reviewStatus: null,
      createdAt: SANDBOX_RECORDED_AT,
    }));
  });

  return {
    packageId,
    source: "SANDBOX_FIXTURE",
    requirementSet: { id: requirementSet.id, revision: requirementSet.revision, status: null },
    requirements: rows,
    candidates: reference.product_configurations.map((entry) => ({
      id: entry.id, manufacturer: entry.manufacturer, model: entry.model, family: entry.family, revision: SANDBOX_REVISION,
    })),
    findings,
    evidence: reference.evidence_sources.map((source) => ({
      id: source.id,
      title: `${source.document}${source.revision ? ` (${source.revision})` : ""}`,
      uri: source.url,
      locator: { section: source.locator },
      trustTier: "primary",
    })),
  };
}
