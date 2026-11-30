import type { ChatOpenAI } from "@langchain/openai";
import type { ModelUsage } from "../../framework/agent-runner.js";
import { runExtractions, structuredExtractionModel, unanimous, type ExtractionModel } from "../../framework/k-run-extraction.js";
import { createChatModel, loadModelConfig, quarantinePrompt } from "../../framework/langchain-adapter.js";
import { detectInjection, type InjectionSignal } from "../../investigation/extraction/injection-detector.js";
import { QuoteLeadTimeExtractionSchema, type QuoteBasis, type QuoteLeadTimeExtraction } from "../types.js";

export interface VendorQuote {
  readonly text: string;
  readonly evidence_ref: string | null;
}

export type QuoteField = keyof QuoteLeadTimeExtraction;

export type LeadTimeUnit = "weeks" | "calendar_days" | "working_days";

/** The quote phrase a kept lead time rests on. Day counts are converted at 7 (calendar) or 5 (working) days per week. */
export interface LeadTimeEvidence {
  readonly phrase: string;
  readonly unit: LeadTimeUnit;
  readonly days_per_week: 7 | 5 | null;
}

export interface QuoteLeadTimeExtractionResult {
  readonly evidence_ref: string | null;
  /** Only fields every run agreed on and that survived the deterministic post-checks. */
  readonly extraction: Partial<QuoteLeadTimeExtraction>;
  /** Share of fields on which all runs returned the same schema-valid value, before post-checks. */
  readonly agreement: number;
  readonly runs: number;
  readonly usage: ModelUsage[];
  readonly unknown_fields: QuoteField[];
  readonly injection_suspected: boolean;
  readonly injection_signals: InjectionSignal[];
  readonly lead_time_evidence: LeadTimeEvidence | null;
}

export interface ExtractQuoteLeadTimeOptions {
  /** Independent extraction runs; a field is kept only when all agree. Default 3. */
  readonly k?: number;
}

const FIELDS = ["lead_time_weeks_min", "lead_time_weeks_max", "basis", "stocked_claim"] as const satisfies readonly QuoteField[];

export const QUOTE_LEAD_TIME_INSTRUCTION = `You read one vendor quote and fill exactly four fields about its lead time.
- lead_time_weeks_min / lead_time_weeks_max: the quoted lead time in weeks. For a single figure put the same value in both. For a range such as "6-8 weeks" put 6 and 8. If the quote states days, divide calendar days by 7 and working or business days by 5. null in both if no lead time is stated (for example "TBD").
- basis: what the lead time is counted from. ARO for after receipt of order; after_approved_submittal for after approval of submittals or drawings; ex_works for ex works, EXW, FOB factory or ready to ship; unstated when the quote does not say.
- stocked_claim: true if the quote says the item is in stock or off the shelf, false if it says made, built or engineered to order or not stocked, null otherwise.
Never infer, convert or invent values that the quote does not state, other than the days-to-weeks conversion above.`;

const NUM = String.raw`(\d+(?:\.\d+)?)`;
const LEAD_TIME = new RegExp(
  String.raw`\b${NUM}(?:\s*(?:-|–|—|to)\s*${NUM})?\s*(?:(weeks?|wks?)|(?:(calendar|working|business)\s+)?days?)\b`,
  "gi",
);
/** Clauses about quote validity, warranty or payment carry durations that are not lead times. */
const NON_LEAD_TIME_CLAUSE = /\b(?:valid(?:ity)?|expir\w*|warrant\w*|guarantee\w*|payment|net\s*\d+)\b/i;

const BASIS_SUPPORT: Record<Exclude<QuoteBasis, "unstated">, RegExp> = {
  ARO: /\bARO\b|\bafter receipt of (?:the )?(?:order|po|purchase order)\b|\bfrom (?:receipt of |date of )?(?:the )?(?:order|po|purchase order)\b/i,
  after_approved_submittal:
    /\bafter (?:receipt of )?approved (?:submittals?|drawings?)\b|\bafter (?:the )?approval of (?:the )?(?:submittals?|drawings?)\b|\bafter (?:submittal|drawing) approval\b|\bfrom (?:submittal |drawing )?approval\b/i,
  ex_works: /\bex[- ]?works\b|\bEXW\b|\bFOB factory\b|\bready to ship\b/i,
};

const NOT_STOCKED = /\b(?:not|non)[- ](?:in[- ])?stock(?:ed)?\b|\bout of stock\b|\b(?:made|built|engineered)[- ]to[- ]order\b/gi;
const STOCKED = /\bstock(?:ed)?\b|\boff[- ]the[- ]shelf\b/i;

interface Mention {
  readonly phrase: string;
  readonly lo: number;
  readonly hi: number;
  readonly unit: LeadTimeUnit;
  readonly days_per_week: 7 | 5 | null;
}

/**
 * The evidence text for post-checks: the quote minus clauses about validity/warranty/payment and minus
 * clauses that themselves read as instructions to the model, so injected figures never count as support.
 */
function evidenceClauses(text: string): string[] {
  return text
    .split(/\n|[.;](?=\s|$)/)
    .map((c) => c.trim())
    .filter((c) => c !== "" && !NON_LEAD_TIME_CLAUSE.test(c) && detectInjection(c).length === 0);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function leadTimeMentions(clauses: readonly string[]): Mention[] {
  const mentions: Mention[] = [];
  for (const clause of clauses) {
    for (const m of clause.matchAll(LEAD_TIME)) {
      const [phrase, a, b, weekUnit, dayKind] = m;
      const lo = Number(a);
      const hi = b === undefined ? lo : Number(b);
      if (!(lo > 0) || hi < lo) continue;
      if (weekUnit) mentions.push({ phrase, lo, hi, unit: "weeks", days_per_week: null });
      else {
        const working = dayKind !== undefined && dayKind.toLowerCase() !== "calendar";
        const perWeek = working ? 5 : 7;
        mentions.push({ phrase, lo: round2(lo / perWeek), hi: round2(hi / perWeek), unit: working ? "working_days" : "calendar_days", days_per_week: perWeek });
      }
    }
  }
  return mentions;
}

const distinct = (mentions: readonly Mention[]) => new Set(mentions.map((m) => `${m.lo}:${m.hi}`)).size;

/** A stated value matches a mention exactly in weeks; a converted day count within 0.1 week of the model's rounding. */
function matches(value: number | null, bound: number, mention: Mention): boolean {
  if (value === null) return true;
  return mention.days_per_week === null ? value === bound : Math.abs(value - bound) <= 0.1;
}

function stockedSupport(text: string): boolean | null {
  if (STOCKED.test(text.replace(NOT_STOCKED, " "))) return true;
  return new RegExp(NOT_STOCKED.source, "i").test(text) ? false : null;
}

/**
 * S5 quarantined quote lead-time extraction: k structured runs over a delimited prompt, unanimous-field
 * agreement, and deterministic post-checks that every kept value is literally supported by the quote text.
 * A quote stating more than one distinct lead time keeps neither. Injection detection never blocks the fields.
 */
export async function extractQuoteLeadTime(
  quote: VendorQuote,
  model: ExtractionModel,
  opts: ExtractQuoteLeadTimeOptions = {},
): Promise<QuoteLeadTimeExtractionResult> {
  const k = opts.k ?? 3;
  const prompt = quarantinePrompt(quote.text, QUOTE_LEAD_TIME_INSTRUCTION);
  const { outputs, usage } = await runExtractions(model, QuoteLeadTimeExtractionSchema, prompt, k);

  const clauses = evidenceClauses(quote.text);
  const evidence = clauses.join("\n");
  const mentions = leadTimeMentions(clauses);
  const extraction: Partial<QuoteLeadTimeExtraction> = {};
  const unknown: QuoteField[] = [];
  let agreed = 0;
  let lead_time_evidence: LeadTimeEvidence | null = null;

  const min = unanimous(outputs, "lead_time_weeks_min");
  const max = unanimous(outputs, "lead_time_weeks_max");
  if (min) agreed++;
  if (max) agreed++;
  if (min && max) {
    if (min.value === null && max.value === null) {
      if (mentions.length === 0) {
        extraction.lead_time_weeks_min = null;
        extraction.lead_time_weeks_max = null;
      }
    } else if (distinct(mentions) === 1) {
      const m = mentions.find((x) => matches(min.value, x.lo, x) && matches(max.value, x.hi, x));
      if (m) {
        extraction.lead_time_weeks_min = min.value === null ? null : m.lo;
        extraction.lead_time_weeks_max = max.value === null ? null : m.hi;
        lead_time_evidence = { phrase: m.phrase, unit: m.unit, days_per_week: m.days_per_week };
      }
    }
  }
  if (!("lead_time_weeks_min" in extraction)) unknown.push("lead_time_weeks_min", "lead_time_weeks_max");

  const basis = unanimous(outputs, "basis");
  if (basis) {
    agreed++;
    const supported = basis.value === "unstated" || BASIS_SUPPORT[basis.value].test(evidence);
    extraction.basis = supported ? basis.value : "unstated";
    if (!supported) unknown.push("basis");
  } else unknown.push("basis");

  const stocked = unanimous(outputs, "stocked_claim");
  if (stocked) {
    agreed++;
    const supported = stocked.value === null || stocked.value === stockedSupport(evidence);
    extraction.stocked_claim = supported ? stocked.value : null;
    if (!supported) unknown.push("stocked_claim");
  } else unknown.push("stocked_claim");

  const injection_signals = detectInjection(quote.text);
  return {
    evidence_ref: quote.evidence_ref,
    extraction,
    agreement: agreed / FIELDS.length,
    runs: k,
    usage,
    unknown_fields: unknown,
    injection_suspected: injection_signals.length > 0,
    injection_signals,
    lead_time_evidence,
  };
}

/** Real extraction-tier model for quote lead times. Parse failures come back as `output: null` so they count as disagreement. */
export function chatQuoteLeadTimeModel(chat: ChatOpenAI = createChatModel(loadModelConfig().extraction)): ExtractionModel {
  return structuredExtractionModel(chat, QuoteLeadTimeExtractionSchema, "quote_lead_time_extraction");
}
