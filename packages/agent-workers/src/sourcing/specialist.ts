import { specialistResultSchema, type HumanHandoff, type SourceRef, type SpecialistResult } from "@pactline/domain";
import { idempotencyKey } from "@pactline/domain/server";
import { runCompliance } from "../compliance/specialist.js";
import { newRunId } from "../investigation/specialist.js";
import { screenPump } from "./pump-screen.js";
import {
  EquivalentsResultSchema,
  FindEquivalentsInputSchema,
  type DiscoveryOffer,
  type DiscoverySource,
  type EquivalentsResult,
  type EvaluatedCandidate,
  type FindEquivalentsRequest,
} from "./types.js";

export interface FindEquivalentsDeps {
  readonly source: DiscoverySource;
  readonly now: () => Date;
}

type Candidate = EquivalentsResult["candidates"][number];
type Rejected = EquivalentsResult["rejected"][number];
type Verdict = EvaluatedCandidate["requested_checks"][number]["verdict"];
type EvaluatedEntry = { value: EvaluatedCandidate; evidence: SourceRef[]; primaryCoverage: number };

const specialist = "pactline_find_equivalents";
const version = "1.0.0";
const envelopeSchema = specialistResultSchema(EquivalentsResultSchema);
const verdictKeys = { PASS: "pass", FAIL: "fail", UNKNOWN: "unknown", NOT_APPLICABLE: "not_applicable" } as const;

export async function findEquivalents(raw: unknown, deps: FindEquivalentsDeps): Promise<SpecialistResult<EquivalentsResult>> {
  const started = performance.now();
  const input = FindEquivalentsInputSchema.parse(raw);
  const now = deps.now();
  const catalog = await deps.source.load(input, now);
  const requirementRevision = catalog?.requirementRevision ?? null;
  const basis = catalog?.basisProductConfigId ?? input.basis_of_design ?? null;
  const manufacturers = new Set(input.acceptable_manufacturers.map((name) => name.toLowerCase()));
  const candidates: Array<EvaluatedEntry & { value: Candidate }> = [];
  const failures: Array<EvaluatedEntry & { value: Extract<Rejected, { reason_code: "REQUIREMENT_FAIL" }> }> = [];
  const unavailable: Array<Extract<Rejected, { reason_code: "MISSING_SNAPSHOT" }>> = [];
  for (const row of catalog?.candidates ?? []) {
    if (row.productConfigId === basis || (manufacturers.size && !manufacturers.has(row.manufacturer.toLowerCase()))) continue;
    const identity = { product_config_id: row.productConfigId, manufacturer: row.manufacturer, model: row.model };
    const snapshot = row.snapshot;
    if (!snapshot || snapshot.configuration.id !== row.productConfigId
      || snapshot.requirementSet.id !== input.requirement_set_id || snapshot.requirementSet.revision !== requirementRevision
      || !snapshot.requirementSet.requirements.length) {
      unavailable.push({
        ...identity, reason_code: "MISSING_SNAPSHOT", evidence_refs: [],
        reason: "The exact configuration and approved requirement revision could not be loaded together.",
      });
      continue;
    }
    const preview = await runCompliance({
      requirement_set_id: input.requirement_set_id, product_config_id: row.productConfigId,
      as_of: now.toISOString(), case_id: input.case_id,
    }, { load: async () => snapshot, now: () => now });
    const screened = screenPump(input, snapshot, now, preview.handoff?.reason_code !== "INJECTION_SUSPECTED");
    const exactChecks = preview.result.checks;
    const verdicts = [...exactChecks, ...screened.requestedChecks].map(({ verdict }) => verdict);
    const fit_breakdown = countVerdicts(verdicts);
    const total = applicableCount(fit_breakdown);
    const evaluated: EvaluatedCandidate = {
      config_revision: snapshot.configRevision,
      fit_score: total ? Math.round(100 * fit_breakdown.pass / total) : 0,
      fit_breakdown,
      compliance_preview: preview,
      requested_checks: screened.requestedChecks,
      affinity_estimate: screened.affinity,
    };
    const sources = [...preview.evidence, ...screened.sources];
    const primaryRefs = new Set(screened.sources.filter((source) => source.trust_tier === "primary").map((source) => source.ref_id));
    const primaryCoverage = exactChecks.reduce((sum, check) => sum + check.confidence.evidence_coverage, 0)
      + screened.requestedChecks.filter((check) => check.evidence_refs.some((ref) => primaryRefs.has(ref))).length;
    const failed = exactChecks.filter(({ mandatory, verdict }) => mandatory && verdict === "FAIL");
    const failedRequest = screened.requestedChecks.filter(({ verdict }) => verdict === "FAIL");
    if (failed.length || failedRequest.length) {
      failures.push({
        value: {
          ...identity, ...evaluated, reason_code: "REQUIREMENT_FAIL",
          reason: [...failed, ...failedRequest].map(({ explanation }) => explanation).join("\n"),
          evidence_refs: [...new Set([
            ...failed.flatMap((check) => [...(check.spec_ref ? [check.spec_ref] : []), ...check.submittal_refs]),
            ...failedRequest.flatMap((check) => check.evidence_refs),
          ])],
        },
        evidence: sources,
        primaryCoverage,
      });
      continue;
    }
    const scoped = row.offers.filter((offer) => (!input.supplier_ids.length || input.supplier_ids.includes(offer.supplierId))
      && (!input.location || offer.location?.trim().toLowerCase() === input.location.toLowerCase()));
    const offers = scoped.map((offer) => assessOffer(offer, input, now))
      .sort((a, b) => Number(b.viable) - Number(a.viable) || a.expires_at.localeCompare(b.expires_at) || a.offer_id.localeCompare(b.offer_id));
    const recorded = offers.some((offer) => offer.viable);
    candidates.push({
      value: {
        ...identity, ...evaluated,
        impeller_mm: snapshot.configuration.impellerDiameterMm, rpm: snapshot.configuration.speedRpm,
        performance_at_duty: screened.performance,
        deltas: [...exactChecks, ...screened.requestedChecks]
          .filter(({ verdict }) => verdict === "FAIL" || verdict === "UNKNOWN").map(({ verdict, explanation }) => `${verdict}: ${explanation}`),
        availability: {
          status: recorded ? "RECORDED" : "UNKNOWN",
          offers,
          reason: recorded ? "A recorded quote covers the requested quantity and arrival date. Confirm availability with the supplier."
            : offers.length ? "The recorded quotes do not establish availability by the need-by date."
              : "No quote is recorded within the requested supplier and delivery scope.",
        },
      },
      evidence: [...sources, ...scoped.map((offer) => offer.source)],
      primaryCoverage,
    });
  }
  const shortlist = candidates.sort((a, b) => compareCandidates(a.value, b.value)).slice(0, input.max_candidates);
  failures.sort((a, b) => a.value.product_config_id.localeCompare(b.value.product_config_id));
  unavailable.sort((a, b) => a.product_config_id.localeCompare(b.product_config_id));
  const considered = [...shortlist, ...failures];
  const evidence = [...new Map(considered.flatMap((entry) => entry.evidence).map((source) => [source.ref_id, source])).values()]
    .sort((a, b) => a.ref_id.localeCompare(b.ref_id));
  const evaluated = shortlist.map(({ value }) => value);
  const rejected = [...failures.map(({ value }) => value), ...unavailable];
  const handoff = reviewHandoff(catalog !== null, evaluated, rejected, now, evidence);
  const breakdowns = considered.map(({ value }) => value.fit_breakdown);
  const total = breakdowns.reduce((sum, counts) => sum + applicableCount(counts), 0);
  const known = breakdowns.reduce((sum, counts) => sum + counts.pass + counts.fail, 0);
  const coverage = breakdowns.reduce((sum, counts) => sum + applicableCount(counts) + counts.not_applicable, 0);
  return envelopeSchema.parse({
    specialist, version, run_id: newRunId(now.getTime()), case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({
      specialist, version, input: {
        request: input, requirementRevision, basis, evidence, unavailable,
        evaluated: considered.map(({ value: { compliance_preview, ...entry } }) => ({
          ...entry, compliance: compliance_preview.result, complianceStatus: compliance_preview.status,
        })),
      },
    }),
    status: evaluated.length ? "NEEDS_HUMAN" : "ABSTAINED",
    result: {
      requirement_set_id: input.requirement_set_id, requirement_revision: requirementRevision, basis_of_design: basis,
      candidates: evaluated, rejected, latency_ms: performance.now() - started, model_cost_usd: 0,
    },
    findings: [],
    confidence: {
      score: total ? known / total : 0,
      tier: known === 0 ? "INSUFFICIENT_EVIDENCE" : known === total ? "PROBABLE" : "POSSIBLE",
      evidence_coverage: coverage ? considered.reduce((sum, entry) => sum + entry.primaryCoverage, 0) / coverage : 0,
      method: "evidence_coverage",
      reason: "Score reflects applicable technical checks resolved by the cited evidence. Recorded quotes are supplier claims.",
    },
    evidence, handoff, next_suggested: [],
    assumptions: [
      "The fit score counts passes across applicable approved and requested checks. Unknown checks stay in the denominator.",
      "Affinity screening evaluates ratios from 0.90 to 1.10 in 1% steps using Q×r, H×r² and P×r³ within the measured flow range. Trim and speed are separate options.",
    ],
    input_versions: requirementRevision === null ? {} : { requirement_rev: String(requirementRevision) },
    generated_at: now.toISOString(), model_usage: [], assertions: [],
  });
}

function countVerdicts(verdicts: readonly Verdict[]): Candidate["fit_breakdown"] {
  const counts = { pass: 0, fail: 0, unknown: 0, not_applicable: 0 };
  for (const verdict of verdicts) counts[verdictKeys[verdict]]++;
  return counts;
}

function applicableCount(counts: Candidate["fit_breakdown"]): number {
  return counts.pass + counts.fail + counts.unknown;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return b.fit_score - a.fit_score
    || (b.performance_at_duty?.efficiency_pct ?? 0) - (a.performance_at_duty?.efficiency_pct ?? 0)
    || (a.performance_at_duty?.npshr_m ?? Number.MAX_VALUE) - (b.performance_at_duty?.npshr_m ?? Number.MAX_VALUE)
    || a.product_config_id.localeCompare(b.product_config_id);
}

function assessOffer(offer: DiscoveryOffer, input: FindEquivalentsRequest, now: Date): Candidate["availability"]["offers"][number] {
  const asOf = now.getTime();
  const today = now.toISOString().slice(0, 10);
  let reason: string | null = null;
  if (Date.parse(offer.quotedAt) > asOf || Date.parse(offer.source.retrieved_at) > asOf) {
    reason = "Quote or its source is dated after this check.";
  } else if (Date.parse(offer.expiresAt) <= asOf || (offer.source.expires_at && Date.parse(offer.source.expires_at) <= asOf)) {
    reason = "Quote or its source has expired.";
  } else if (offer.quantity < input.quantity) {
    reason = "Quoted quantity is below the requested quantity.";
  } else if (!offer.arrivalDate) {
    reason = "The quote does not state an arrival date.";
  } else if (offer.arrivalDate < today || offer.arrivalDate > input.need_by) {
    reason = "The quoted arrival falls outside the current delivery window.";
  }
  return {
    offer_id: offer.id, offer_revision: offer.revision, supplier_id: offer.supplierId, quantity: offer.quantity,
    location: offer.location ?? null, arrival_date: offer.arrivalDate, lead_time_days: offer.leadTimeDays,
    unit_price: offer.unitPrice, currency: offer.currency,
    quoted_at: offer.quotedAt, expires_at: offer.expiresAt, sandbox: offer.isSandbox,
    source_ref: offer.source.ref_id, viable: reason === null, viability_reason: reason,
  };
}

function reviewHandoff(
  hasCatalog: boolean, candidates: readonly Candidate[], rejected: readonly Rejected[], now: Date, evidence: readonly SourceRef[],
): HumanHandoff {
  let reason: HumanHandoff["reason_code"] = "POLICY_THRESHOLD";
  let question = "Review the cited configuration checks and confirm any proposed substitution.";
  if (!hasCatalog) {
    reason = "MISSING_EVIDENCE";
    question = "Provide the current approved requirement set and a recorded basis of design if one was specified.";
  } else if (candidates.some((item) => item.compliance_preview.handoff?.reason_code === "INJECTION_SUSPECTED")) {
    reason = "INJECTION_SUSPECTED";
    question = "Provide clean copies of the affected submittals for engineering review.";
  } else if (candidates.some((item) => item.fit_breakdown.unknown > 0) || rejected.some((item) => item.reason_code === "MISSING_SNAPSHOT")) {
    reason = "MISSING_EVIDENCE";
    question = "Resolve the missing specification or exact configuration evidence before reviewing a substitution.";
  } else if (!candidates.length) {
    reason = rejected.length ? "POLICY_THRESHOLD" : "OUT_OF_DOMAIN";
    question = "The requested catalog scope yielded no eligible exact configuration. Review the requirements and supply additional catalog evidence.";
  }
  return {
    reason_code: reason, question, required_role: "ENGINEER_OF_RECORD",
    options: [{ id: "review_candidates", label: "Review catalog evidence", effect: "Verify the exact configuration and unresolved checks before authorizing a substitution." }],
    due_by: new Date(now.getTime() + 86_400_000).toISOString(), blocking: true,
    context_refs: evidence.map((source) => source.ref_id),
  };
}
