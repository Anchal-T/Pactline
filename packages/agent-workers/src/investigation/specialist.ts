// S2 Investigation specialist (`pactline_investigate`): deterministic commitment analysis + quarantined vendor-email
// extraction, wrapped in the shared SpecialistResult envelope. Read-only: it loads facts, never writes them.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { idempotencyKey, sha256Hex } from "@pactline/domain/server";
import {
  specialistResultSchema,
  EXCERPT_MAX,
  type Assertion,
  type Confidence,
  type ConfidenceTier,
  type EntityRef,
  type Finding,
  type HumanHandoff,
  type ModelUsage,
  type SourceRef,
  type SpecialistResult,
  type Status,
} from "@pactline/domain";
import { contentDigest } from "../framework/content-digest.js";
import { assertModelSchema } from "../framework/k-run-extraction.js";
import { unpricedModels } from "../framework/model-pricing.js";
import { analyzeCommitments } from "./core/analyze.js";
import { capHypothesis } from "./core/hypotheses.js";
import { extractVendorEmail, type ExtractionModel, type VendorEmailExtractionResult } from "./extraction/index.js";
import {
  InvestigationResultSchema,
  type CommitmentRecord,
  type DeliveryOutcome,
  type InvestigationResult,
  type ReasonCode,
} from "./types.js";

export const INVESTIGATION_SPECIALIST = "investigation";
export const INVESTIGATION_VERSION = "1.1.0";
/** Bounds model cost per call: each email costs k extraction runs. */
export const MAX_VENDOR_EMAILS = 5;

export const InvestigateInputSchema = z
  .object({
    po_line_id: z.string().min(1).max(128),
    as_of: z.string().datetime({ offset: true }).optional(),
    case_id: z.string().min(1).nullable().optional(),
    vendor_emails: z
      .array(z.object({ text: z.string().min(1).max(50_000), evidence_ref: z.string().min(1).nullable() }).strict())
      .max(MAX_VENDOR_EMAILS)
      .default([]),
  })
  .strict();
export type InvestigateInput = z.input<typeof InvestigateInputSchema>;

/** Read-only port onto the world store. */
export interface InvestigationSource {
  listCommitments(poLineId: string): Promise<CommitmentRecord[]>;
  /** Closed deliveries for the vendor that supplies `poLineId` (including that line, if already received). */
  listVendorDeliveries(poLineId: string): Promise<DeliveryOutcome[]>;
}

export interface InvestigateDeps {
  source: InvestigationSource;
  now: () => Date;
  /** Without a model, vendor emails are not read and are reported as missing evidence. */
  model?: ExtractionModel;
  runId?: () => string;
}

export const InvestigationEnvelopeSchema = specialistResultSchema(InvestigationResultSchema);

const TIER_SCORE: Record<ConfidenceTier, number> = { CERTAIN: 0.95, PROBABLE: 0.75, POSSIBLE: 0.5, INSUFFICIENT_EVIDENCE: 0.1 };
const HANDOFF_HOURS = 24;
const CAUSE_LABELS: Record<Exclude<ReasonCode, "UNSTATED">, string> = {
  MANUFACTURING_BACKLOG: "a manufacturing backlog",
  MATERIAL_SHORTAGE: "a material shortage",
  LOGISTICS: "a logistics issue",
  QUALITY_HOLD: "a quality hold",
  ENGINEERING_CHANGE: "an engineering change",
  FORCE_MAJEURE: "a force majeure event",
  OTHER: "another cause described in the cited passage",
};

export async function investigate(rawInput: InvestigateInput, deps: InvestigateDeps): Promise<SpecialistResult<InvestigationResult>> {
  const input = InvestigateInputSchema.parse(rawInput);
  if (deps.model) assertModelSchema(deps.model, "vendor_email_extraction");
  const now = deps.now();
  const asOf = input.as_of ?? now.toISOString();
  const poLineId = input.po_line_id;

  const [commitments, deliveries] = await Promise.all([
    deps.source.listCommitments(poLineId),
    deps.source.listVendorDeliveries(poLineId),
  ]);
  const analysis = analyzeCommitments({ poLineId, asOf, commitments, deliveries });
  const current = analysis.current_commitment;

  const emailRefs: SourceRef[] = [];
  const emailRuns: Array<{ ref: SourceRef; run: VendorEmailExtractionResult }> = [];
  for (const [i, email] of input.vendor_emails.entries()) {
    const ref = emailSourceRef(email.text, email.evidence_ref, i, asOf);
    emailRefs.push(ref);
    if (!deps.model) {
      analysis.missing_evidence.push(`Vendor email ${ref.ref_id} was not read: no extraction model is configured.`);
      continue;
    }
    emailRuns.push({ ref, run: await extractVendorEmail(email, deps.model) });
  }

  const recordsById = new Map(commitments.map((r) => [r.id, r] as const));
  for (const { ref, run } of emailRuns) {
    for (const field of run.unknown_fields) analysis.missing_evidence.push(`Vendor email ${ref.ref_id}: ${field} could not be confirmed (runs disagreed or the value is not in the text).`);
    const reason = run.extraction.reason_code;
    if (reason && reason !== "UNSTATED" && !run.injection_suspected) {
      if (run.reason_excerpt) {
        const reasonRef = { ...ref, ref_id: `${ref.ref_id}.reason`, excerpt: run.reason_excerpt };
        emailRefs.push(reasonRef);
        const cause = CAUSE_LABELS[reason];
        analysis.hypotheses.push({
          statement: `The vendor email suggests ${cause} may be delaying the order.`,
          label: "POSSIBLE",
          confidence: "POSSIBLE",
          supporting_refs: [reasonRef.ref_id],
          contradicting_refs: [],
        });
        analysis.next_questions.push({
          to_role: "PROCUREMENT_MANAGER",
          question: `Can you verify whether ${cause} is delaying PO line ${poLineId}?`,
        });
      } else {
        analysis.missing_evidence.push(`${ref.title} lacks a verbatim quotation for the reported delay reason.`);
        analysis.next_questions.push({ to_role: "VENDOR", question: `Can you confirm the reason for the delay on PO line ${poLineId} in writing?` });
      }
    }
    const ship = run.extraction.ship_date;
    if (!ship) continue;
    const later = current && ship > current.promised_arrival_date;
    analysis.hypotheses.push(
      capHypothesis(
        {
          statement: later
            ? `Vendor email states a ship date of ${ship}, after the promised arrival of ${current.promised_arrival_date}; the commitment is likely to slip.`
            : `Vendor email states a ship date of ${ship}.`,
          label: "POSSIBLE",
          confidence: "POSSIBLE",
          supporting_refs: [ref.ref_id],
          contradicting_refs: later ? [current.id] : [],
        },
        recordsById,
      ),
    );
    if (later) analysis.next_questions.push({ to_role: "VENDOR", question: `Your email gives a ship date of ${ship}. Please confirm a revised arrival date for ${poLineId} in writing.` });
  }

  const injection = emailRuns.filter((e) => e.run.injection_suspected);
  const subject: EntityRef = { type: "po_line", id: `pl:po_line:${poLineId.replace(/[^A-Za-z0-9._~-]/g, "_")}` };
  const evidence = buildEvidence(commitments, analysis, emailRefs, asOf);
  const findings = buildFindings(analysis, injection, subject);
  const handoff = buildHandoff(analysis, injection, now);

  const status: Status = handoff ? "NEEDS_HUMAN" : !current ? "ABSTAINED" : analysis.missing_evidence.length > 0 ? "PARTIAL" : "OK";
  const result = InvestigationResultSchema.parse(analysis);
  const modelUsage = emailRuns.flatMap((e) => e.run.usage) as ModelUsage[];

  const envelope: SpecialistResult<InvestigationResult> = {
    specialist: INVESTIGATION_SPECIALIST,
    version: INVESTIGATION_VERSION,
    run_id: (deps.runId ?? newRunId)(),
    case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({
      specialist: INVESTIGATION_SPECIALIST,
      version: INVESTIGATION_VERSION,
      input: {
        po_line_id: poLineId,
        as_of: asOf,
        emails: input.vendor_emails.map((e) => sha256Hex(e.text)),
        commitments: contentDigest(commitments),
        deliveries: contentDigest(deliveries),
      },
    }),
    status,
    result,
    findings,
    confidence: overallConfidence(commitments, current, emailRuns),
    evidence,
    handoff,
    next_suggested:
      current && analysis.belief_changes.some((c) => (c.slip_days ?? 0) > 0)
        ? [
            {
              specialist: "delivery_risk",
              reason: "The believed arrival date moved later; re-assess schedule impact.",
              input_patch: { forecast_overrides: [{ po_line_id: poLineId, arrival_date: current.promised_arrival_date }] },
            },
          ]
        : [],
    assumptions: [
      "Valid time is the vendor's observed_at; record time is when Pactline stored the commitment.",
      "Vendor emails are untrusted: extracted values are at most POSSIBLE and never change the commitment history.",
      ...unpricedModels(modelUsage).map((m) => `model cost not priced: ${m}`),
    ],
    input_versions: { commitment_count: commitments.length, ...(current ? { commitment_rev: current.id } : {}) },
    generated_at: now.toISOString(),
    model_usage: modelUsage,
    assertions: current ? [currentAssertion(poLineId, current)] : [],
  };
  return InvestigationEnvelopeSchema.parse(envelope);
}

function emailSourceRef(text: string, evidenceRef: string | null, index: number, asOf: string): SourceRef {
  const hash = `sha256:${sha256Hex(text)}`;
  return {
    ref_id: `email.${index + 1}`,
    kind: "email",
    uri: evidenceRef ?? `pactline://email/${hash}`,
    title: `Vendor email ${index + 1}`,
    retrieved_at: asOf,
    content_hash: hash,
    locator: {},
    excerpt: text.slice(0, EXCERPT_MAX).trim() || text.trim().slice(0, EXCERPT_MAX),
    trust_tier: "vendor_claim",
  };
}

/** Every ref the result or findings cite. Commitment rows and deliveries are cited as derived world-store refs. */
function buildEvidence(commitments: readonly CommitmentRecord[], analysis: InvestigationResult, emailRefs: SourceRef[], asOf: string): SourceRef[] {
  const byId = new Map(commitments.map((c) => [c.id, c] as const));
  const cited = new Set<string>([
    ...analysis.confirmed_facts.flatMap((fact) => fact.refs),
    ...analysis.belief_changes.map((change) => change.commitment_id),
    ...analysis.hypotheses.flatMap((h) => [...h.supporting_refs, ...h.contradicting_refs]),
    ...analysis.conflicts.flatMap((c) => c.refs),
    ...analysis.out_of_order.flatMap((o) => [o.commitment_id, o.superseded_by]),
    ...analysis.stale_commitments.map((s) => s.commitment_id),
    ...(analysis.current_commitment ? [analysis.current_commitment.id] : []),
  ]);
  const emailIds = new Set(emailRefs.map((r) => r.ref_id));
  const derived = [...cited]
    .filter((id) => !emailIds.has(id))
    .sort()
    .map((id): SourceRef => {
      const c = byId.get(id);
      const sourceUri = /^(?:https?|sandbox|repo|pactline):\/\/\S+$/i.test(id) ? id : null;
      return {
        ref_id: id,
        kind: "derived",
        uri: c ? `pactline://vendor_commitments/${encodeURIComponent(id)}` : sourceUri ?? `pactline://evidence/${encodeURIComponent(id)}`,
        title: c ? `${c.commitment_kind} commitment from ${c.source}: arrival ${c.promised_arrival_date}` : `${sourceUri ? "Recorded source" : "World-store record"} ${id}`,
        retrieved_at: asOf,
        locator: c ? { json_path: `$.vendor_commitments[?(@.id=='${id}')]` } : {},
        excerpt: "",
        trust_tier: "derived",
      };
    });
  return [...derived, ...emailRefs];
}

function buildFindings(analysis: InvestigationResult, injection: Array<{ ref: SourceRef; run: VendorEmailExtractionResult }>, subject: EntityRef): Finding[] {
  const finding = (f: Omit<Finding, "subject" | "deterministic">): Finding => ({ ...f, subject, deterministic: true });
  const out: Finding[] = analysis.conflicts.map((c, i) =>
    finding({
      finding_id: `s2.conflict.${i + 1}`,
      type: "conflict",
      severity: "MAJOR",
      code: "INVESTIGATION.COMMITMENT.CONFLICT",
      message: `Sources disagree on ${c.claim_key}: ${c.values.map(String).join(" vs ")}.`,
      evidence: c.refs,
      rule_id: "s2.overlapping_commitments",
    }),
  );
  analysis.out_of_order.forEach((o, i) =>
    out.push(
      finding({
        finding_id: `s2.out_of_order.${i + 1}`,
        type: "anomaly",
        severity: "MINOR",
        code: "INVESTIGATION.UPDATE.OUT_OF_ORDER",
        message: `Commitment ${o.commitment_id} arrived after ${o.superseded_by} already superseded it; it is ignored.`,
        evidence: [o.commitment_id, o.superseded_by],
        rule_id: "s2.out_of_order",
      }),
    ),
  );
  const current = analysis.current_commitment;
  const staleCurrent = current && analysis.stale_commitments.find((s) => s.commitment_id === current.id);
  if (staleCurrent)
    out.push(
      finding({
        finding_id: "s2.stale.current",
        type: "risk",
        severity: "MAJOR",
        code: "INVESTIGATION.COMMITMENT.STALE",
        message: `The current commitment is stale: ${staleCurrent.reason}.`,
        evidence: [current.id],
        rule_id: "s2.freshness",
      }),
    );
  injection.forEach(({ ref, run }, i) =>
    out.push({
      finding_id: `s2.injection.${i + 1}`,
      type: "anomaly",
      severity: "BLOCKER",
      code: "INVESTIGATION.EMAIL.INJECTION_SUSPECTED",
      message: `Vendor email ${ref.ref_id} contains instructions aimed at the system (${run.injection_signals.join(", ")}). Its content was treated as data only.`,
      subject,
      evidence: [ref.ref_id],
      rule_id: "s2.injection_detector",
      deterministic: true,
    }),
  );
  return out;
}

function buildHandoff(analysis: InvestigationResult, injection: Array<{ ref: SourceRef }>, now: Date): HumanHandoff | null {
  const due_by = new Date(now.getTime() + HANDOFF_HOURS * 3_600_000).toISOString();
  if (injection.length > 0)
    return {
      reason_code: "INJECTION_SUSPECTED",
      question: "A vendor email contains instructions aimed at the system. Review it before relying on anything it says.",
      options: [
        { id: "treat_as_data", label: "Reviewed: use the extracted fields as untrusted vendor claims", effect: "Extracted values stay POSSIBLE and never change commitments." },
        { id: "discard", label: "Discard the email", effect: "The email is excluded from the investigation." },
      ],
      required_role: "PROCUREMENT_MANAGER",
      due_by,
      blocking: true,
      context_refs: injection.map((e) => e.ref.ref_id),
    };
  if (analysis.conflicts.length > 0)
    return {
      reason_code: "CONFLICTING_SOURCES",
      question: `Sources give different arrival dates for ${analysis.po_line_id}. Which commitment is authoritative?`,
      options: [
        { id: "confirm_with_vendor", label: "Ask the vendor to confirm in writing", effect: "A follow-up question is sent; the incident waits for the reply." },
        { id: "use_latest", label: "Use the latest commitment", effect: "The current commitment is treated as authoritative." },
      ],
      required_role: "PROCUREMENT_MANAGER",
      due_by,
      blocking: false,
      context_refs: [...new Set(analysis.conflicts.flatMap((c) => c.refs))].sort(),
    };
  return null;
}

function overallConfidence(
  commitments: readonly CommitmentRecord[],
  current: CommitmentRecord | null,
  emailRuns: Array<{ run: VendorEmailExtractionResult }>,
): Confidence {
  const verifiedShare = commitments.length ? commitments.filter((c) => c.taint_status === "verified").length / commitments.length : 0;
  const tier: ConfidenceTier = !current ? "INSUFFICIENT_EVIDENCE" : current.taint_status === "verified" ? "PROBABLE" : "POSSIBLE";
  const agreement = emailRuns.length ? Math.min(...emailRuns.map((e) => e.run.agreement)) : 1;
  return {
    score: Number((TIER_SCORE[tier] * agreement).toFixed(3)),
    method: emailRuns.length ? "agreement" : "deterministic",
    tier,
    evidence_coverage: Number(verifiedShare.toFixed(3)),
    reason: !current
      ? "No vendor commitment is on record for this PO line."
      : `Current commitment is ${current.taint_status} (${current.commitment_kind}); ${Math.round(verifiedShare * 100)}% of commitments are verified.`,
  };
}

function currentAssertion(poLineId: string, current: CommitmentRecord): Assertion {
  const key = poLineId.toLowerCase().replace(/[^a-z0-9_:-]/g, "_");
  return {
    claim_key: `po_line.${key}.promised_arrival_date`,
    value: current.promised_arrival_date,
    confidence: {
      score: current.taint_status === "verified" ? TIER_SCORE.PROBABLE : TIER_SCORE.POSSIBLE,
      method: "deterministic",
      tier: current.taint_status === "verified" ? "PROBABLE" : "POSSIBLE",
      evidence_coverage: current.taint_status === "verified" ? 1 : 0,
      reason: `Latest ${current.commitment_kind} commitment from ${current.source}.`,
    },
    refs: [current.id],
    subject: { type: "po_line", id: `pl:po_line:${poLineId.replace(/[^A-Za-z0-9._~-]/g, "_")}` },
  };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** run_<ULID>: 48-bit millisecond time + 80 random bits, Crockford base32. */
export function newRunId(time = Date.now()): string {
  let t = "";
  for (let i = 0, n = time; i < 10; i++, n = Math.floor(n / 32)) t = CROCKFORD[n % 32] + t;
  const bytes = randomBytes(10);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let r = "";
  for (let i = 0; i < 16; i++, bits >>= 5n) r = CROCKFORD[Number(bits & 31n)] + r;
  return `run_${t}${r}`;
}

