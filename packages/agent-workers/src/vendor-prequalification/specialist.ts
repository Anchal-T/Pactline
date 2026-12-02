import { performance } from "node:perf_hooks";
import { AssertionSchema, canonicalJson, specialistResultSchema, type Confidence, type Finding, type HumanHandoff, type SourceRef, type SpecialistResult } from "@pactline/domain";
import { idempotencyKey, sha256Hex } from "@pactline/domain/server";
import { matchVendorIdentity, type VendorIdentity } from "@pactline/entity-resolver";
import { contentDigest } from "../framework/content-digest.js";
import { newRunId } from "../investigation/specialist.js";
import {
  PrequalifyVendorInputSchema,
  PrequalScorecardSchema,
  registryDimensions,
  registryRules,
  type PrequalifyVendorInput,
  type PrequalScorecard,
  type RegistrySnapshot,
} from "./types.js";

type Criterion = PrequalScorecard["scorecard"][number];
type CitedSnapshot = { snapshot: RegistrySnapshot; ref: SourceRef };
const specialist = "vendor_prequalification";
const version = "1.0.0";
const envelopeSchema = specialistResultSchema(PrequalScorecardSchema);
const priority = { PASS: 0, FLAG: 1, FAIL: 2 };
const DAY_MS = 86_400_000;
const DEFAULT_VALIDITY_DAYS = 90;

export interface PrequalifyVendorDeps {
  registry: readonly RegistrySnapshot[];
  now: () => Date;
  /** Canonical vendor identity from the world store. Caller-supplied IDs cannot rebind an existing vendor. */
  getVendorIdentity?: (vendorId: string) => Promise<VendorIdentity | null>;
}

export async function prequalifyVendor(rawInput: PrequalifyVendorInput, deps: PrequalifyVendorDeps): Promise<SpecialistResult<PrequalScorecard>> {
  const started = performance.now();
  const input = PrequalifyVendorInputSchema.parse(rawInput);
  const now = deps.now();
  const subject = "type" in input.vendor ? { type: "vendor" as const, id: input.vendor.id } : null;
  const vendor = "type" in input.vendor ? await deps.getVendorIdentity?.(input.vendor.id.slice("pl:vendor:".length)) ?? null : input.vendor;
  const matched: RegistrySnapshot[] = [];
  const possible: PrequalScorecard["possible_matches"] = [];

  if (vendor) {
    for (const snapshot of deps.registry) {
      if (snapshot.jurisdiction !== input.jurisdiction || (snapshot.scope !== "both" && snapshot.scope !== input.scope)) continue;
      if (Date.parse(snapshot.source.retrieved_at) > now.getTime()) continue;

      const match = matchVendorIdentity(vendor, snapshot.vendor, input.jurisdiction);
      if (match.decision === "MATCH") matched.push(snapshot);
      if (match.decision === "POSSIBLE" && isCurrent(snapshot, now)) {
        possible.push({ name: snapshot.vendor.name, confidence: match.confidence, uri: snapshot.source.uri, retrieved_at: snapshot.source.retrieved_at });
      }
    }
  }

  const records = currentRecords(matched, now);
  const possibleMatches = possible.sort((a, b) => b.confidence - a.confidence || a.name.localeCompare(b.name) || a.uri.localeCompare(b.uri));
  const bestMatch = records.length ? 1 : possibleMatches[0]?.confidence ?? 0;
  const identity = records.length
    ? gradeCriterion("identity", "PASS", records, "An official registry identifier matches the vendor.")
    : gradeCriterion("identity", "UNKNOWN", [], vendor ? "No current record has a matching official registry identifier." : "The vendor identity is unavailable in the world store.");
  const scorecard = [identity, ...registryDimensions.map((dimension) => {
    const evidence = records.filter(({ snapshot }) => snapshot.dimension === dimension);
    const statuses = evidence.map(({ snapshot }) => registryRules[dimension][snapshot.observation]).filter((status) => status !== undefined);
    const grade = statuses.sort((a, b) => priority[b] - priority[a])[0];
    if (grade) return gradeCriterion(dimension, grade, evidence, "Rated using the matched records listed for this criterion.");
    const missingBis = dimension === "certification" && input.jurisdiction === "IN" && identity.status === "PASS";
    return gradeCriterion(dimension, missingBis ? "FLAG" : "UNKNOWN", [], missingBis ? "BIS certification evidence is missing." : "No current, matched evidence is available.");
  })];
  const overall = overallGrade(scorecard);
  const primaryCoverage = scorecard.filter((criterion) => criterion.confidence.evidence_coverage === 1).length / scorecard.length;
  const evidence = records.map(({ ref }) => ref);
  const incomplete = scorecard.filter((row) => row.status === "UNKNOWN" || row.confidence.score < 1);
  const handoff: HumanHandoff | null = overall === "FLAG" || incomplete.length > 0 ? {
    reason_code: identity.status === "UNKNOWN" && possibleMatches.length ? "LOW_CONFIDENCE" : incomplete.length ? "MISSING_EVIDENCE" : "POLICY_THRESHOLD",
    question: incomplete.length
      ? `Can procurement verify the vendor evidence for ${incomplete.map((row) => row.dimension).join(", ")}?`
      : "Can procurement review the flagged vendor criteria before qualification?",
    options: [{ id: "review_vendor_evidence", label: "Review vendor evidence", effect: "Verify the vendor's identity, registry records and supporting documents." }],
    required_role: "PROCUREMENT_MANAGER",
    due_by: new Date(now.getTime() + DAY_MS).toISOString(),
    blocking: true,
    context_refs: evidence.map((ref) => ref.ref_id),
  } : null;

  const findings: Finding[] = subject ? scorecard.filter((row) => row.status === "FAIL" || row.status === "FLAG").map((row) => ({
    finding_id: `s7.${row.dimension}`,
    type: "risk",
    severity: row.status === "FAIL" ? "BLOCKER" : "MAJOR",
    code: `PREQUAL.${row.dimension.toUpperCase()}.${row.status}`,
    ...(row.status === "FAIL" ? { verdict: "FAIL" as const } : {}),
    message: `${row.dimension} is ${row.status}. ${row.confidence.reason}`,
    subject,
    evidence: row.evidence,
    rule_id: `s7.${row.dimension}`,
    deterministic: true,
  })) : [];
  const debarment = scorecard.find((row) => row.dimension === "debarment");
  const debarmentAssertion = subject && debarment?.status === "FAIL" ? AssertionSchema.safeParse({
    claim_key: `vendor.${subject.id}.debarred`,
    value: true,
    subject,
    confidence: debarment.confidence,
    refs: debarment.evidence,
  }) : null;
  const registryRevision = contentDigest(records.map(({ snapshot }) => snapshot));

  return envelopeSchema.parse({
    specialist,
    version,
    run_id: newRunId(now.getTime()),
    case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({ specialist, version, input: { ...input, vendor, vendor_ref: subject, registryRevision, possibleMatches } }),
    status: handoff ? "NEEDS_HUMAN" : "OK",
    result: { scorecard, overall, match_confidence: bestMatch, possible_matches: possibleMatches, latency_ms: performance.now() - started },
    findings,
    confidence: {
      score: primaryCoverage,
      method: "evidence_coverage",
      tier: primaryCoverage === 1 ? "CERTAIN" : primaryCoverage > 0 ? "POSSIBLE" : "INSUFFICIENT_EVIDENCE",
      evidence_coverage: primaryCoverage,
      reason: "Share of scorecard criteria with primary evidence for their rating.",
    },
    evidence,
    handoff,
    next_suggested: [],
    assumptions: [
      "The scorecard covers the available cached records for the requested jurisdiction and scope.",
      "The scorecard uses deterministic rules and incurs zero model cost.",
      ...(evidence.some((ref) => ref.trust_tier === "synthetic") ? ["The cache contains synthetic sandbox evidence."] : []),
    ],
    input_versions: { vendor_registry: registryRevision },
    generated_at: now.toISOString(),
    model_usage: [],
    assertions: debarmentAssertion?.success ? [debarmentAssertion.data] : [],
  });
}

function expiresAt(snapshot: RegistrySnapshot): number {
  const { expires_at, retrieved_at } = snapshot.source;
  return expires_at ? Date.parse(expires_at) : Date.parse(retrieved_at) + DEFAULT_VALIDITY_DAYS * DAY_MS;
}

function isCurrent(snapshot: RegistrySnapshot, now: Date): boolean {
  return expiresAt(snapshot) > now.getTime();
}

function recordKey(snapshot: RegistrySnapshot): string {
  const { uri, locator } = snapshot.source;
  const identity = snapshot.record_id ? { id: snapshot.record_id }
    : Object.keys(locator).length ? { locator } : { excerpt: snapshot.record_text };
  return canonicalJson([uri, snapshot.dimension, snapshot.scope, identity]);
}

function currentRecords(snapshots: RegistrySnapshot[], now: Date): CitedSnapshot[] {
  const newest = new Map<string, number>();
  for (const snapshot of snapshots) {
    const key = recordKey(snapshot);
    newest.set(key, Math.max(newest.get(key) ?? -Infinity, Date.parse(snapshot.source.retrieved_at)));
  }
  const records = new Map<string, CitedSnapshot>();
  for (const snapshot of snapshots) {
    if (newest.get(recordKey(snapshot)) !== Date.parse(snapshot.source.retrieved_at) || !isCurrent(snapshot, now)) continue;
    const ref: SourceRef = {
      ...snapshot.source,
      ref_id: `s7.registry.${contentDigest([snapshot]).slice("sha256:".length)}`,
      content_hash: `sha256:${sha256Hex(snapshot.record_text)}`,
      excerpt: snapshot.record_text,
      expires_at: snapshot.source.expires_at ?? new Date(expiresAt(snapshot)).toISOString(),
    };
    records.set(ref.ref_id, { snapshot, ref });
  }
  return [...records.values()].sort((a, b) => a.ref.ref_id.localeCompare(b.ref.ref_id));
}

function gradeCriterion(dimension: Criterion["dimension"], status: Criterion["status"], records: CitedSnapshot[], reason: string): Criterion {
  const decisive = dimension === "identity" ? records : records.filter(({ snapshot }) => registryRules[snapshot.dimension][snapshot.observation] === status);
  const primary = decisive.some(({ ref }) => ref.trust_tier === "primary");
  const confidence: Confidence = {
    score: primary ? 1 : decisive.length ? 0.5 : 0,
    method: "evidence_coverage",
    tier: primary ? "CERTAIN" : decisive.length ? "POSSIBLE" : "INSUFFICIENT_EVIDENCE",
    evidence_coverage: primary ? 1 : 0,
    reason,
  };
  return { dimension, status, facts: records.map(({ ref }) => ref.excerpt), evidence: records.map(({ ref }) => ref.ref_id), confidence };
}

function overallGrade(scorecard: Criterion[]): PrequalScorecard["overall"] {
  if (scorecard[0]?.status !== "PASS") return "UNKNOWN";
  const ratings = new Set(scorecard.map((row) => row.status));
  if (ratings.has("FAIL")) return "FAIL";
  if (ratings.has("FLAG")) return "FLAG";
  return ratings.has("UNKNOWN") ? "UNKNOWN" : "PASS";
}
