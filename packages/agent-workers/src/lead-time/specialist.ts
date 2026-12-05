// S5 Lead-Time Forecast specialist (`pactline_forecast_lead_time`): split-conformal intervals around a confirmed
// quote, or a verified market-report prior when there is none, wrapped in the shared SpecialistResult envelope.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { idempotencyKey, sha256Hex } from "@pactline/domain/server";
import {
  EXCERPT_MAX,
  specialistResultSchema,
  type Confidence,
  type EntityRef,
  type Finding,
  type HumanHandoff,
  type SourceRef,
  type SpecialistResult,
  type Status,
} from "@pactline/domain";
import { contentDigest } from "../framework/content-digest.js";
import { assertModelSchema } from "../framework/k-run-extraction.js";
import { unpricedModels } from "../framework/model-pricing.js";
import { newRunId, type InvestigationSource } from "../investigation/specialist.js";
import type { DeliveryOutcome } from "../investigation/types.js";
import { loadLeadTimeEvalData } from "./core/calibration.js";
import { forecastLeadTime, type QuoteInput } from "./core/forecast.js";
import { extractQuoteLeadTime, type ExtractionModel, type QuoteLeadTimeExtractionResult } from "./extraction/index.js";
import {
  LeadTimeForecastSchema,
  MarketReportPriorSchema,
  QuoteBasisSchema,
  type CalibrationPair,
  type LeadTimeForecast,
  type MarketReportPrior,
} from "./types.js";

export const LEAD_TIME_SPECIALIST = "lead_time_forecast";
export const LEAD_TIME_VERSION = "1.0.0";

/**
 * Market-report categories that may inform a prior for each product class. Chilled-water end-suction pumps fall
 * under broad "HVAC equipment" and "mechanical equipment" ranges; reports scoped to other equipment (chillers, AHUs,
 * switchgear, refrigerant pumps) are excluded with a reason, never silently borrowed.
 */
export const PRIOR_CATEGORIES: Readonly<Record<ProductClass, readonly string[]>> = {
  hvac_centrifugal_pump: ["hvac_equipment", "mechanical_equipment"],
};
export const PRODUCT_CLASSES = ["hvac_centrifugal_pump"] as const;
type ProductClass = (typeof PRODUCT_CLASSES)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const ForecastLeadTimeInputSchema = z
  .object({
    product_class: z.enum(PRODUCT_CLASSES),
    config_flags: z
      .object({ stocked: z.boolean().optional(), engineered_to_order: z.boolean().optional(), special_materials: z.boolean().optional(), seismic: z.boolean().optional() })
      .strict()
      .default({}),
    /** Vendor history is looked up through this PO line's vendor. */
    po_line_id: z.string().min(1).max(128).optional(),
    /** Raw quote text, read by the quarantined extractor. */
    quote_text: z.object({ text: z.string().min(1).max(50_000), evidence_ref: z.string().min(1).nullable() }).strict().optional(),
    /** A quote already confirmed in the world store (e.g. a supplier offer row). Requires its evidence ref. */
    quote: z
      .object({
        lead_time_weeks_min: z.number().positive().max(260).nullable(),
        lead_time_weeks_max: z.number().positive().max(260),
        basis: QuoteBasisSchema,
        evidence_ref: z.string().min(1),
      })
      .strict()
      .optional(),
    order_date: isoDate.optional(),
    need_by_date: isoDate.optional(),
    case_id: z.string().min(1).nullable().optional(),
  })
  .strict()
  .refine((i) => !(i.quote && i.quote_text), { message: "pass either quote or quote_text, not both" });
export type ForecastLeadTimeInput = z.input<typeof ForecastLeadTimeInputSchema>;

export interface LeadTimeData {
  calibration: readonly CalibrationPair[];
  heldout: readonly CalibrationPair[];
  priors: readonly MarketReportPrior[];
}

export interface ForecastLeadTimeDeps {
  now: () => Date;
  data: LeadTimeData;
  /** Optional: vendor history via the PO line's vendor (the S2 world-store adapter satisfies this). */
  history?: Pick<InvestigationSource, "listVendorDeliveries">;
  /** Without a model, quote_text is not read and the forecast falls back to the prior. */
  model?: ExtractionModel;
  runId?: () => string;
}

const CALIBRATION_REF = "lead_time.calibration";
const PRIORS_FILE = new URL("../../../../data/market-reports/lead-time-priors.json", import.meta.url);

/** The repo's synthetic calibration/held-out pairs and verified market-report registry. */
export function loadLeadTimeData(dataDirectory?: string): LeadTimeData {
  const { calibration, heldout } = loadLeadTimeEvalData(dataDirectory ? join(dataDirectory, "eval", "lead-time") : undefined);
  const registryFile = dataDirectory ? join(dataDirectory, "market-reports", "lead-time-priors.json") : PRIORS_FILE;
  const registry = JSON.parse(readFileSync(registryFile, "utf8")) as { entries: unknown[] };
  return { calibration, heldout, priors: registry.entries.map((e) => MarketReportPriorSchema.parse(e)) };
}

export const LeadTimeEnvelopeSchema = specialistResultSchema(LeadTimeForecastSchema);

export async function forecastLeadTimeSpecialist(rawInput: ForecastLeadTimeInput, deps: ForecastLeadTimeDeps): Promise<SpecialistResult<LeadTimeForecast>> {
  const input = ForecastLeadTimeInputSchema.parse(rawInput);
  if (deps.model) assertModelSchema(deps.model, "quote_lead_time_extraction");
  const now = deps.now();
  const asOf = now.toISOString();

  const vendorHistory: DeliveryOutcome[] = input.po_line_id && deps.history ? await deps.history.listVendorDeliveries(input.po_line_id) : [];

  let quote: QuoteInput | null = null;
  let quoteRef: SourceRef | null = null;
  let extraction: QuoteLeadTimeExtractionResult | null = null;
  const missing: string[] = [];
  if (input.quote) {
    quote = { weeks_min: input.quote.lead_time_weeks_min, weeks_max: input.quote.lead_time_weeks_max, basis: input.quote.basis };
    quoteRef = derivedRef("quote.confirmed", `pactline://evidence/${encodeURIComponent(input.quote.evidence_ref)}`, `Confirmed quote ${input.quote.evidence_ref}`, asOf);
  } else if (input.quote_text) {
    quoteRef = quoteTextRef(input.quote_text.text, input.quote_text.evidence_ref, asOf);
    if (!deps.model) missing.push("The quote text was not read: no extraction model is configured.");
    else {
      extraction = await extractQuoteLeadTime(input.quote_text, deps.model);
      const e = extraction.extraction;
      if (e.lead_time_weeks_max != null) quote = { weeks_min: e.lead_time_weeks_min ?? null, weeks_max: e.lead_time_weeks_max, basis: e.basis ?? "unstated", stocked_claim: e.stocked_claim ?? null };
      else missing.push("The quote's lead time could not be confirmed from its text (runs disagreed or no lead time is stated).");
      if (extraction.lead_time_evidence) quoteRef = { ...quoteRef, excerpt: extraction.lead_time_evidence.phrase.slice(0, EXCERPT_MAX) };
    }
  }

  const allowed = new Set(PRIOR_CATEGORIES[input.product_class]);
  const applicable = deps.data.priors.filter((p) => allowed.has(p.category));
  const outOfScope = deps.data.priors
    .filter((p) => !allowed.has(p.category))
    .map((p) => ({ ref_id: p.ref_id, reason: `category ${p.category} does not cover ${input.product_class}` }));

  const forecast = forecastLeadTime({
    quote,
    config_flags: input.config_flags,
    vendor_history: vendorHistory,
    calibration: deps.data.calibration,
    heldout: deps.data.heldout,
    priors: applicable,
    order_date: input.order_date ?? null,
    need_by_date: input.need_by_date ?? null,
  });
  const result = LeadTimeForecastSchema.parse({ ...forecast, priors_excluded: [...forecast.priors_excluded, ...outOfScope] });

  const priorRefs = deps.data.priors.filter((p) => result.priors_used.includes(p.ref_id)).map((p) => marketReportRef(p));
  const calibrationRef = derivedRef(CALIBRATION_REF, "repo://data/eval/lead-time/calibration.csv", `Lead-time calibration pairs (${result.calibration.synthetic ? "SYNTHETIC" : "observed"}, n=${result.calibration.n})`, asOf);
  const evidence = [calibrationRef, ...(quoteRef ? [quoteRef] : []), ...priorRefs];

  const subject: EntityRef | null = input.po_line_id ? { type: "po_line", id: `pl:po_line:${input.po_line_id.replace(/[^A-Za-z0-9._~-]/g, "_")}` } : null;
  const injection = extraction?.injection_suspected ? extraction : null;
  const findings = buildFindings(result, injection, subject, quoteRef);
  const handoff = buildHandoff(result, injection, quoteRef, now);
  const usage = extraction?.usage ?? [];
  if (extraction) for (const f of extraction.unknown_fields) missing.push(`Quote field ${f} could not be confirmed.`);

  const status: Status = handoff ? "NEEDS_HUMAN" : result.source === "none" ? "ABSTAINED" : missing.length > 0 ? "PARTIAL" : "OK";

  return LeadTimeEnvelopeSchema.parse({
    specialist: LEAD_TIME_SPECIALIST,
    version: LEAD_TIME_VERSION,
    run_id: (deps.runId ?? newRunId)(),
    case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({
      specialist: LEAD_TIME_SPECIALIST,
      version: LEAD_TIME_VERSION,
      input: {
        ...input,
        quote_text: input.quote_text ? sha256Hex(input.quote_text.text) : null,
        vendor_history: contentDigest(vendorHistory),
        calibration: contentDigest(deps.data.calibration),
        heldout: contentDigest(deps.data.heldout),
        priors: contentDigest(deps.data.priors),
      },
    }),
    status,
    result,
    findings,
    confidence: confidenceFor(result),
    evidence,
    handoff,
    next_suggested:
      input.po_line_id && result.p50_weeks !== null
        ? [
            {
              specialist: "delivery_risk",
              reason: "Use this lead-time distribution for the PO line in the schedule Monte Carlo.",
              input_patch: { forecast_overrides: [{ po_line_id: input.po_line_id, lead_time_weeks: { p50: result.p50_weeks, interval_80: result.interval_80, interval_95: result.interval_95 } }] },
            },
          ]
        : [],
    assumptions: [
      ...(result.calibration.synthetic ? ["Calibration pairs are SYNTHETIC (data/eval/lead-time, seed 74031); real-world coverage is unmeasured."] : []),
      `Market priors are limited to categories ${[...allowed].join(", ")}; none is specific to chilled-water centrifugal pumps unless marked.`,
      ...missing,
      ...unpricedModels(usage).map((m) => `model cost not priced: ${m}`),
    ],
    input_versions: { calibration_n: result.calibration.n, priors_registry: deps.data.priors.length },
    generated_at: asOf,
    model_usage: usage,
    assertions: [],
  });
}

function confidenceFor(r: LeadTimeForecast): Confidence {
  const calibration_ref = "data/eval/lead-time/calibration.csv";
  if (r.source === "none" || r.p50_weeks === null)
    return { score: 0.05, method: "conformal", tier: "INSUFFICIENT_EVIDENCE", evidence_coverage: 0, reason: "No confirmed quote and no applicable verified market range: the forecast abstains.", calibration_ref };
  const interval = r.interval_80 ? { lo: r.interval_80.lo, hi: r.interval_80.hi, unit: "weeks", coverage: r.interval_80.coverage } : undefined;
  if (r.source === "market_prior")
    return {
      score: 0.2,
      method: "evidence_coverage",
      tier: "INSUFFICIENT_EVIDENCE",
      ...(interval ? { interval } : {}),
      evidence_coverage: 0,
      reason: "Forecast rests on broad market ranges that are not pump-specific; ask the vendor for a firm lead time.",
    };
  const measured = r.calibration.heldout_coverage_80;
  return {
    score: r.low_information ? 0.3 : 0.5,
    method: "conformal",
    tier: r.low_information ? "INSUFFICIENT_EVIDENCE" : "POSSIBLE",
    ...(interval ? { interval } : {}),
    evidence_coverage: 0,
    reason: `Split-conformal interval around the quote; measured held-out 80% coverage ${measured === null ? "unavailable" : measured.toFixed(2)} on ${r.calibration.synthetic ? "synthetic" : "observed"} pairs (n=${r.calibration.heldout_n}).`,
    calibration_ref,
  };
}

function buildFindings(r: LeadTimeForecast, injection: QuoteLeadTimeExtractionResult | null, subject: EntityRef | null, quoteRef: SourceRef | null): Finding[] {
  if (!subject) return [];
  const out: Finding[] = [];
  if (r.low_information)
    out.push({
      finding_id: "s5.low_information",
      type: "risk",
      severity: "MAJOR",
      code: "LEADTIME.FORECAST.LOW_INFORMATION",
      message: "The lead-time range is too wide to plan against; a firm vendor commitment is needed.",
      subject,
      evidence: [CALIBRATION_REF, ...r.priors_used],
      rule_id: "s5.width_gt_3x_p50",
      deterministic: true,
    });
  if (injection && quoteRef)
    out.push({
      finding_id: "s5.injection",
      type: "anomaly",
      severity: "BLOCKER",
      code: "LEADTIME.QUOTE.INJECTION_SUSPECTED",
      message: `The quote contains instructions aimed at the system (${injection.injection_signals.join(", ")}). Its content was treated as data only.`,
      subject,
      evidence: [quoteRef.ref_id],
      rule_id: "s5.injection_detector",
      deterministic: true,
    });
  return out;
}

function buildHandoff(r: LeadTimeForecast, injection: QuoteLeadTimeExtractionResult | null, quoteRef: SourceRef | null, now: Date): HumanHandoff | null {
  const due_by = new Date(now.getTime() + 24 * 3_600_000).toISOString();
  if (injection && quoteRef)
    return {
      reason_code: "INJECTION_SUSPECTED",
      question: "The vendor quote contains instructions aimed at the system. Review it before relying on its lead time.",
      options: [
        { id: "treat_as_data", label: "Reviewed: use the extracted lead time as an untrusted vendor claim", effect: "The forecast keeps the extracted values; nothing else changes." },
        { id: "discard", label: "Discard the quote", effect: "The forecast falls back to the market prior." },
      ],
      required_role: "PROCUREMENT_MANAGER",
      due_by,
      blocking: true,
      context_refs: [quoteRef.ref_id],
    };
  if (r.low_information && r.source !== "none")
    return {
      reason_code: "LOW_CONFIDENCE",
      question: "The lead-time range is too wide to plan against. Ask the vendor for a firm, written lead time and its basis (ARO or after approved submittals).",
      options: [
        { id: "request_commitment", label: "Request a firm vendor commitment", effect: "A follow-up is drafted; the forecast is re-run when the reply arrives." },
        { id: "accept_range", label: "Plan against the wide range", effect: "The schedule uses the current interval as is." },
      ],
      required_role: "PROCUREMENT_MANAGER",
      due_by,
      blocking: false,
      context_refs: [CALIBRATION_REF, ...r.priors_used],
    };
  return null;
}

function derivedRef(ref_id: string, uri: string, title: string, asOf: string): SourceRef {
  return { ref_id, kind: "derived", uri, title, retrieved_at: asOf, locator: {}, excerpt: "", trust_tier: "derived" };
}

function quoteTextRef(text: string, evidenceRef: string | null, asOf: string): SourceRef {
  const hash = `sha256:${sha256Hex(text)}`;
  return {
    ref_id: "quote.1",
    kind: "quote",
    uri: evidenceRef ?? `pactline://quote/${hash}`,
    title: "Vendor quote",
    retrieved_at: asOf,
    content_hash: hash,
    locator: {},
    excerpt: text.slice(0, EXCERPT_MAX).trim(),
    trust_tier: "vendor_claim",
  };
}

function marketReportRef(p: MarketReportPrior): SourceRef {
  return {
    ref_id: p.ref_id,
    kind: "market_report",
    uri: p.uri,
    title: p.title,
    publisher: p.publisher,
    retrieved_at: p.retrieved_at,
    ...(p.content_hash ? { content_hash: p.content_hash } : {}),
    locator: p.locator,
    excerpt: p.excerpt,
    trust_tier: "secondary",
  };
}
