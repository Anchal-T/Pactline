import { asId, type SourceRef } from "@pactline/domain";
import {
  CentrifugalPumpModule,
  convert,
  interpolate,
  validateCurve,
  type Attribute,
  type ComplianceFinding,
  type GenericRequirement,
  type HeadAtFlowRequirement,
  type PumpRequirement,
  type RequirementBase,
} from "@pactline/equipment-module";
import { locatedSource } from "../compliance/extraction.js";
import type { ComplianceSnapshot } from "../compliance/types.js";
import type { EquivalentsResult, FindEquivalentsRequest, RequestedCheck } from "./types.js";

type Candidate = EquivalentsResult["candidates"][number];
type Curve = Extract<ReturnType<typeof validateCurve>, { ok: true }>["curve"];
type DutyPoint = { flow_m3h: number; head_m: number };

export function screenPump(
  request: FindEquivalentsRequest,
  snapshot: ComplianceSnapshot,
  now: Date,
  usableSubmittal: boolean,
): {
  requestedChecks: RequestedCheck[];
  performance: Candidate["performance_at_duty"];
  affinity: Candidate["affinity_estimate"];
  sources: SourceRef[];
} {
  const config = snapshot.configuration;
  const cite = (key?: string) => usableSubmittal && key
    ? locatedSource(snapshot.submittalSources[key], "submittal", now.getTime())
    : undefined;
  const validated = validateCurve(config.curve, config);
  const curveSource = validated.ok ? cite(validated.curve.evidenceRef) : undefined;
  const curve = validated.ok && curveSource ? validated.curve : undefined;
  const sources = new Map<string, SourceRef>();
  const attributes: Record<string, Attribute> = Object.create(null);
  const requirements: PumpRequirement[] = [];
  const requirement = (section: string): RequirementBase => ({
    id: asId(section), mandatory: true, source: { document: "discovery request", section },
  });
  const addAttributeCheck = (rule: GenericRequirement, attribute?: Attribute) => {
    if (attribute && cite(attribute.evidenceRef)) attributes[rule.property] = attribute;
    requirements.push(rule);
  };
  const { duty, constraints } = request;
  if (duty) {
    requirements.push({ ...requirement("duty head"), kind: "HEAD_AT_FLOW", flowM3h: duty.flow_m3h, minHeadM: duty.head_m });
    if (duty.npsha_m !== undefined && duty.min_npsh_margin_m !== undefined) {
      requirements.push({
        ...requirement("NPSH margin"), kind: "NPSH_MARGIN", flowM3h: duty.flow_m3h,
        npshAvailableM: duty.npsha_m, minMarginM: duty.min_npsh_margin_m,
      });
    }
    if (duty.fluid) {
      addAttributeCheck({ ...requirement("fluid"), kind: "STRING_MATCH", property: "fluid", oneOf: [duty.fluid] },
        curve && { value: config.fluid, evidenceRef: curve.evidenceRef });
    }
  }
  if (constraints.flange) {
    addAttributeCheck({ ...requirement("flange"), kind: "STRING_MATCH", property: "flange", oneOf: [constraints.flange] }, config.attributes.flange);
  }
  const materials = config.attributes.materials;
  for (const material of constraints.materials ?? []) {
    const property = `includes material "${material}"`;
    addAttributeCheck({ ...requirement(property), kind: "BOOLEAN", property, expected: true },
      typeof materials?.value === "string" ? {
        value: materials.value.split(/[,;|\n]/).some((value) => normalize(value) === normalize(material)),
        evidenceRef: materials.evidenceRef,
      } : undefined);
  }
  for (const [property, limit] of [
    ["footprint_length_mm", constraints.footprint_mm?.length],
    ["footprint_width_mm", constraints.footprint_mm?.width],
  ] as const) {
    if (limit === undefined) continue;
    const attribute = config.attributes[property];
    const value = typeof attribute?.value === "number" ? convert(attribute.value, attribute.unit ?? "mm", "mm") : undefined;
    addAttributeCheck({ ...requirement(property), kind: "NUMERIC", property, unit: "mm", comparison: { op: "LTE", value: limit } },
      attribute && value !== undefined && value > 0 ? { value, unit: "mm", evidenceRef: attribute.evidenceRef } : undefined);
  }
  for (const [property, unit, operation, required, value] of [
    ["motor voltage", "V", "EQ", constraints.motor_voltage_v, config.motor?.voltageV],
    ["motor phases", "ph", "EQ", constraints.motor_phases, config.motor?.phases],
    ["motor frequency", "Hz", "EQ", constraints.motor_frequency_hz, config.motor?.frequencyHz],
    ["motor rated power", "kW", "LTE", constraints.max_kw, config.motor?.ratedPowerKw],
  ] as const) {
    if (required === undefined) continue;
    addAttributeCheck({ ...requirement(property), kind: "NUMERIC", property, unit, comparison: { op: operation, value: required } },
      value !== undefined && value > 0 && config.motor ? { value, unit, evidenceRef: config.motor.evidenceRef } : undefined);
  }

  const requestedReport = CentrifugalPumpModule.evaluate({ ...snapshot.requirementSet, requirements },
    { ...config, attributes, curve: curve ? config.curve : undefined });
  const requestedChecks = requestedReport.findings.map((finding) => {
    const evidenceRefs = finding.evidenceRefs.flatMap((key) => {
      const source = cite(key);
      if (!source) return [];
      sources.set(source.ref_id, source);
      return [source.ref_id];
    });
    const error = readingError(finding, snapshot);
    return {
      requirement: finding.requirementId,
      verdict: error > 0 ? "UNKNOWN" as const : finding.result,
      explanation: error > 0 ? `${finding.explanation}. The margin is within the stated ±${error} m reading error.` : finding.explanation,
      evidence_refs: [...new Set(evidenceRefs)],
    };
  });
  const target = duty ?? approvedDuty(snapshot);
  const performance = curve && curveSource && target ? dutyPerformance(curve, curveSource.ref_id, target.flow_m3h) : null;
  const affinity = curve && curveSource && target
    && (!duty?.fluid || normalize(duty.fluid) === normalize(config.fluid))
    ? affinityEstimate(curve, curveSource.ref_id, target, config.impellerDiameterMm, config.speedRpm) : null;
  if (curveSource && (performance || affinity)) sources.set(curveSource.ref_id, curveSource);
  return { requestedChecks, performance, affinity, sources: [...sources.values()] };
}

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function approvedDuty(snapshot: ComplianceSnapshot): DutyPoint | undefined {
  const head = snapshot.requirementSet.requirements.find((rule): rule is HeadAtFlowRequirement =>
    rule.kind === "HEAD_AT_FLOW" && rule.mandatory && !rule.appliesWhen
    && Number.isFinite(rule.flowM3h) && rule.flowM3h > 0 && Number.isFinite(rule.minHeadM) && rule.minHeadM > 0);
  if (head) return { flow_m3h: head.flowM3h, head_m: head.minHeadM };
}

function readingError(finding: ComplianceFinding, snapshot: ComplianceSnapshot): number {
  const { errorBands } = snapshot;
  if (!errorBands || finding.margin === undefined) return 0;
  const curveReading = finding.requirementId === "duty head" ? { kind: "HEAD_AT_FLOW", id: "head-at-duty" }
    : finding.requirementId === "NPSH margin" ? { kind: "NPSH_MARGIN", id: "npsh-margin" } : null;
  if (!curveReading) return 0;
  const ids = [curveReading.id, ...snapshot.requirementSet.requirements.filter((rule) => rule.kind === curveReading.kind)
    .map((rule) => rule.id)];
  const band = Math.max(0, ...ids.map((id) => errorBands[id] ?? 0).filter(Number.isFinite));
  return Math.abs(finding.margin) <= band ? band : 0;
}

function dutyPerformance(curve: Curve, ref: string, flow: number): Candidate["performance_at_duty"] {
  const head = interpolate(curve, flow, "headM");
  if (!head.ok) return null;
  const efficiency = interpolate(curve, flow, "efficiencyPct");
  const npshr = interpolate(curve, flow, "npshrM");
  const powers = curve.points.map((point) => point.powerKw);
  return {
    flow_m3h: flow,
    head_m: head.value,
    efficiency_pct: efficiency.ok ? efficiency.value : null,
    npshr_m: npshr.ok && npshr.value >= 0 ? npshr.value : null,
    peak_shaft_power_kw: powers.every((value): value is number => value !== undefined && value >= 0) ? Math.max(...powers) : null,
    source_curve_ref: ref,
  };
}

function affinityEstimate(curve: Curve, ref: string, duty: DutyPoint, impeller: number, speed: number): Candidate["affinity_estimate"] {
  // Use a small grid around the recorded geometry. The equivalent source flow must stay on the measured curve.
  const projections = [];
  for (let step = 90; step <= 110; step++) {
    const ratio = step / 100;
    const sourceFlow = duty.flow_m3h / ratio;
    const head = interpolate(curve, sourceFlow, "headM");
    if (!head.ok || head.value <= 0) continue;
    const power = interpolate(curve, sourceFlow, "powerKw");
    projections.push({ ratio, head: head.value * ratio ** 2, power: power.ok && power.value >= 0 ? power.value * ratio ** 3 : null });
  }
  const heads = projections.map(({ head }) => head);
  if (duty.head_m < Math.min(...heads) || duty.head_m > Math.max(...heads)) return null;
  const best = projections.sort((a, b) => Math.abs(a.head - duty.head_m) - Math.abs(b.head - duty.head_m)
    || Math.abs(a.ratio - 1) - Math.abs(b.ratio - 1))[0];
  if (!best || best.ratio === 1) return null;
  return {
    ratio: best.ratio,
    target_head_m: duty.head_m,
    estimated_flow_m3h: duty.flow_m3h,
    estimated_head_m: best.head,
    estimated_power_kw: best.power,
    trim_at_catalog_speed_mm: impeller * best.ratio,
    speed_at_catalog_trim_rpm: speed * best.ratio,
    source_curve_ref: ref,
    requires_manufacturer_and_engineer_verification: true,
  };
}
