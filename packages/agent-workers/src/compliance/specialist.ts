import {
  canonicalJson,
  type Confidence,
  type EntityRef,
  type Finding,
  type HumanHandoff,
  type SourceRef,
  type SpecialistResult,
} from "@pactline/domain";
import { idempotencyKey, sha256Hex } from "@pactline/domain/server";
import { CentrifugalPumpModule, type ComplianceFinding, type PumpRequirement } from "@pactline/equipment-module";
import { unpricedModels } from "../framework/model-pricing.js";
import { newRunId } from "../investigation/specialist.js";
import { layoutAvailableAt, locatedSource, projectSubmittal, requirementFields } from "./extraction.js";
import {
  complianceEnvelopeSchema,
  complianceInputSchema,
  type ComplianceCheck,
  type ComplianceDeps,
  type ComplianceInput,
  type ComplianceResult,
} from "./types.js";

const SPECIALIST = "spec_submittal_compliance";
const VERSION = "1.0.0";

type Reason = HumanHandoff["reason_code"];
interface EvaluatedCheck {
  readonly check: ComplianceCheck;
  readonly reason: Reason | null;
}

export async function runCompliance(
  rawInput: ComplianceInput,
  deps: ComplianceDeps,
): Promise<SpecialistResult<ComplianceResult>> {
  const input = complianceInputSchema.parse(rawInput);
  const now = deps.now?.() ?? new Date();
  const asOf = input.as_of ? Date.parse(input.as_of) : now.getTime();
  const loaded = await deps.load(input);
  const snapshot = loaded?.requirementSet.id === input.requirement_set_id
      && loaded.configuration.id === input.product_config_id ? loaded : null;
  const inputVersions = snapshot ? {
    requirement_rev: String(snapshot.requirementSet.revision),
    config_rev: String(snapshot.configRevision),
  } : {};
  const base = {
    specialist: SPECIALIST,
    version: VERSION,
    run_id: deps.runId?.() ?? newRunId(now.getTime()),
    case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({
      specialist: SPECIALIST,
      version: VERSION,
      input: { ...input, evidence_refs: [...new Set(input.evidence_refs)].sort(), inputVersions,
        document_layouts: (snapshot?.layouts ?? []).map((layout) => ({
          id: layout.doc_id,
          hash: layout.metadata.content_hash,
          validity: layout.source_validity,
          available: layoutAvailableAt(layout, asOf),
        })).sort((left, right) => left.id.localeCompare(right.id)),
        unavailable_evidence: [...(snapshot?.unavailableEvidenceRefs ?? [])].sort(),
        spec_sources: Object.entries(snapshot?.specSources ?? {}).map(([key, ref]) => [key, locatedSource(ref, "spec", asOf) ?? null]).sort(),
        submittal_sources: Object.entries(snapshot?.submittalSources ?? {}).map(([key, ref]) => [key, locatedSource(ref, "submittal", asOf) ?? null]).sort() },
    }),
    input_versions: inputVersions,
    generated_at: now.toISOString(),
    assertions: [],
    next_suggested: [],
  };
  const identity = {
    tag: input.tag ?? input.product_config_id,
    requirement_set_id: input.requirement_set_id,
    product_config_id: input.product_config_id,
  };
  if (!snapshot?.requirementSet.requirements.length) {
    const reason = "Provide the approved requirement set revision and the exact submitted pump configuration.";
    return complianceEnvelopeSchema.parse({
      ...base,
      status: "ABSTAINED",
      result: { ...identity, checks: [], verdict: null, substitution_blocked: true, markup_items: [] },
      findings: [],
      evidence: [],
      confidence: confidenceFor("INSUFFICIENT_EVIDENCE", 0, reason),
      handoff: makeHandoff("MISSING_EVIDENCE", reason, [], now, true),
      model_usage: [],
      assumptions: [],
    });
  }

  const projected = await projectSubmittal(snapshot, deps.extraction, asOf);
  const report = CentrifugalPumpModule.evaluate(snapshot.requirementSet, projected.configuration);
  const sources = new Map<string, SourceRef>();
  const evaluated: EvaluatedCheck[] = report.findings.map((finding, index) => {
    const requirement = snapshot.requirementSet.requirements[index]!;
    const fields = requirementFields(requirement, finding.result);
    const spec = locatedSource(snapshot.specSources[requirement.id], "spec", asOf);
    const references = finding.evidenceRefs.map((ref) => projected.sources.get(ref) ?? []);
    const conflicts = [
      ...(projected.identityMismatch ?? []),
      ...fields.flatMap((field) => projected.conflicts.get(field) ?? []),
    ];
    const submittals = [...references.flat(), ...conflicts];
    const specRef = spec ? addSource(sources, spec) : null;
    const submittalRefs = [...new Set(submittals.map((source) => addSource(sources, source)))];
    const fullyCited = Boolean(spec && submittalRefs.length && references.every((refs) => refs.length));
    const error = snapshot.errorBands?.[requirement.id];
    const uncertain = error !== undefined && Number.isFinite(error) && error > 0
      && finding.margin !== undefined && (finding.result === "FAIL" ? -finding.margin <= error : finding.margin < error);
    let reason: Reason | null = null;
    let explanation = finding.explanation;
    if (projected.injection) {
      reason = "INJECTION_SUSPECTED";
      explanation = "The supplied document contains instructions addressed to an automated reviewer. Provide a clean copy for evaluation.";
    } else if (conflicts.length || fields.some((field) => projected.conflicts.has(field))) {
      reason = "CONFLICTING_SOURCES";
      explanation = "The readings disagree about this requirement or the identity of the submitted pump.";
    } else if (projected.extractionIncomplete) {
      reason = "MISSING_EVIDENCE";
      explanation = "A requested submittal is unavailable, expired, unreadable, or contains an unverified pump identity.";
    } else if (fields.some((field) => projected.unverifiedFields.has(field))) {
      reason = "MISSING_EVIDENCE";
      explanation = "The requested submittal contains a reading that could not be verified for this check.";
    } else if (!fullyCited || finding.result === "UNKNOWN") {
      reason = "MISSING_EVIDENCE";
      if (finding.result !== "UNKNOWN") {
        explanation = "This check needs the cited specification clause and all supporting submittal readings with page and bounding box.";
      }
    } else if (uncertain) {
      reason = "LOW_CONFIDENCE";
      explanation = `${finding.explanation}. The margin is within the stated ±${error} reading error.`;
    } else if (finding.result === "FAIL" && finding.mandatory) {
      reason = "POLICY_THRESHOLD";
    }

    const verdict = reason && reason !== "POLICY_THRESHOLD" ? "UNKNOWN" : finding.result;
    const discloseMeasurement = fullyCited && (!reason || reason === "POLICY_THRESHOLD" || reason === "LOW_CONFIDENCE");
    const coverage = (Number(spec?.trust_tier === "primary")
      + Number(submittals.some((ref) => ref.trust_tier === "primary"))) / 2;
    return {
      reason,
      check: {
        requirement_id: requirement.id,
        mandatory: finding.mandatory,
        verdict,
        ...(discloseMeasurement ? measurement(finding) : {}),
        ...(spec ? requiredMeasure(requirement) : {}),
        spec_ref: specRef,
        submittal_ref: submittalRefs[0] ?? null,
        submittal_refs: submittalRefs,
        confidence: confidenceFor(
          verdict === "UNKNOWN" ? "INSUFFICIENT_EVIDENCE" : coverage === 1 ? "CERTAIN" : "PROBABLE",
          coverage,
          explanation,
        ),
        explanation,
      },
    };
  });
  const checks = evaluated.map(({ check }) => check);
  const blocking = evaluated.filter(({ check }) => check.mandatory && ["FAIL", "UNKNOWN"].includes(check.verdict));
  const rejected = blocking.some(({ check }) => check.verdict === "FAIL");
  const abstains = projected.injection || (blocking.length > 0 && !rejected)
    || checks.every((check) => check.verdict === "UNKNOWN");
  const markup = checks.filter((check) => check.verdict === "FAIL" || check.verdict === "UNKNOWN");
  const verdict = rejected ? "REJECT" : abstains ? null : markup.length ? "APPROVE_AS_NOTED" : "APPROVE";
  const handoffItems = blocking.length ? blocking : evaluated.filter(({ reason }) => reason !== null);
  const handoffReason = projected.injection ? "INJECTION_SUSPECTED"
    : (["CONFLICTING_SOURCES", "LOW_CONFIDENCE", "MISSING_EVIDENCE", "POLICY_THRESHOLD"] as const)
      .find((reason) => handoffItems.some((item) => item.reason === reason));
  const handoff = handoffReason
    ? makeHandoff(
      handoffReason,
      handoffItems.map(({ check }) => `${check.requirement_id}: ${check.explanation}`).join("\n"),
      handoffItems.flatMap(({ check }) => citationIds(check)),
      now,
      blocking.length > 0 || abstains,
    )
    : null;
  const subject: EntityRef = {
    type: "product_config",
    id: `pl:product_config:${snapshot.configuration.id.replace(/^pl:product_config:/, "").replace(/[^A-Za-z0-9._~-]/g, "_")}`,
  };
  const coverage = checks.reduce((sum, check) => sum + check.confidence.evidence_coverage, 0) / checks.length;
  return complianceEnvelopeSchema.parse({
    ...base,
    status: abstains ? "ABSTAINED" : handoff?.blocking ? "NEEDS_HUMAN" : markup.length ? "PARTIAL" : "OK",
    result: {
      ...identity,
      checks,
      verdict,
      substitution_blocked: blocking.length > 0 || abstains,
      markup_items: markup.map((check) => `${check.requirement_id}: ${check.explanation}`),
    },
    findings: evaluated.map((item) => asFinding(item, subject)),
    evidence: [...sources.values()],
    confidence: confidenceFor(
      abstains ? "INSUFFICIENT_EVIDENCE" : coverage === 1 ? "CERTAIN" : "PROBABLE",
      coverage,
      abstains ? "The evidence does not support a compliance recommendation."
        : "The pump evaluator computed the findings from the cited requirement revision and submitted configuration.",
    ),
    handoff,
    model_usage: projected.modelUsage,
    assumptions: [
      "The verdict is a technical recommendation for the Engineer of Record.",
      ...unpricedModels(projected.modelUsage).map((model) => `Model cost is unpriced for ${model}.`),
    ],
  });
}

function addSource(sources: Map<string, SourceRef>, ref: SourceRef): string {
  const existing = sources.get(ref.ref_id);
  if (!existing) {
    sources.set(ref.ref_id, ref);
    return ref.ref_id;
  }
  if (canonicalJson(existing) === canonicalJson(ref)) return ref.ref_id;
  const refId = `${ref.ref_id}.${sha256Hex(canonicalJson(ref))}`;
  sources.set(refId, { ...ref, ref_id: refId });
  return refId;
}

function measurement(finding: ComplianceFinding): Partial<ComplianceCheck> {
  const { observed, margin } = finding;
  return {
    measured: typeof observed === "number" && !Number.isFinite(observed) ? undefined : observed,
    margin: margin !== undefined && Number.isFinite(margin) ? margin : undefined,
  };
}

function requiredMeasure(requirement: PumpRequirement): Partial<ComplianceCheck> {
  switch (requirement.kind) {
    case "HEAD_AT_FLOW":
      return { required: requirement.minHeadM, unit: "m" };
    case "EFFICIENCY_AT_DUTY":
      return { required: requirement.minEfficiencyPct, unit: "%" };
    case "NPSH_MARGIN":
      return { required: requirement.minMarginM, unit: "m" };
    case "NUMERIC": {
      const { comparison, unit } = requirement;
      const required = comparison.op === "RANGE"
        ? `${comparison.min}–${comparison.max}`
        : Number.isFinite(comparison.value) ? comparison.value : undefined;
      return { required, unit: unit || undefined };
    }
    case "STRING_MATCH":
      return { required: requirement.oneOf.join(" / ") };
    case "BOOLEAN":
      return { required: requirement.expected };
    case "MOTOR_SUPPLY":
      return { required: `${requirement.voltageV} V, ${requirement.phases} phases, ${requirement.frequencyHz} Hz, ${requirement.minEfficiencyClass} or higher${requirement.nonOverloading ? ", no overload" : ""}` };
  }
}

function citationIds(check: ComplianceCheck): string[] {
  return [...(check.spec_ref ? [check.spec_ref] : []), ...check.submittal_refs];
}

function asFinding({ check, reason }: EvaluatedCheck, subject: EntityRef): Finding {
  const { verdict } = check;
  return {
    finding_id: `compliance.${check.requirement_id}`,
    type: reason === "CONFLICTING_SOURCES" ? "conflict" : verdict === "FAIL" ? "noncompliance"
      : verdict === "UNKNOWN" ? "scope_gap" : "info",
    severity: verdict === "PASS" || verdict === "NOT_APPLICABLE" ? "INFO" : check.mandatory ? "BLOCKER" : "MINOR",
    code: `COMPLIANCE.CHECK.${reason ?? verdict}`,
    verdict,
    message: check.explanation,
    subject,
    measured: typeof check.measured === "boolean" ? String(check.measured) : check.measured,
    required: typeof check.required === "boolean" ? String(check.required) : check.required,
    margin: check.margin,
    evidence: citationIds(check),
    rule_id: check.requirement_id,
    deterministic: true,
  };
}

function confidenceFor(tier: Confidence["tier"], coverage: number, reason: string): Confidence {
  return {
    score: tier === "INSUFFICIENT_EVIDENCE" ? 0 : tier === "CERTAIN" ? 1 : 0.8,
    tier,
    evidence_coverage: coverage,
    method: "deterministic",
    reason,
  };
}

function makeHandoff(
  reason_code: Reason,
  question: string,
  refs: string[],
  now: Date,
  blocking: boolean,
): HumanHandoff {
  return {
    reason_code,
    question: `Can the Engineer of Record resolve the following checks before deciding whether to accept the submittal?\n${question}`,
    options: [{
      id: "request_evidence",
      label: "Review the submission and request corrections",
      effect: "The check can be rerun against the corrected or clarified submittal.",
    }],
    required_role: "ENGINEER_OF_RECORD",
    due_by: new Date(now.getTime() + 86_400_000).toISOString(),
    blocking,
    context_refs: [...new Set(refs)],
  };
}
