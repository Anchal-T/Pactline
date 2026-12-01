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
/** Words that tie a nearby duration to delivery: lead time, shipment, dispatch or a counting basis. */
const DELIVERY_CUE = String.raw`lead[- ]?times?|deliver(?:y|ies|ed)?|ship(?:s|ped|ping|ments?)?|dispatch(?:ed|es)?|ARO|after receipt of (?:the )?(?:order|po|purchase order)|from (?:receipt of |date of )?(?:the )?(?:order|po|purchase order)|approved (?:submittals?|drawings?)|approval of (?:the )?(?:submittals?|drawings?)|(?:submittal|drawing) approval|from approval|ex[- ]?works|EXW|FOB|ready to ship`;
/** Words that tie a nearby duration to something other than delivery: validity, warranty, payment, site work, reviews. */
const OTHER_CUE = String.raw`valid(?:ity)?|expir\w*|warrant\w*|guarantee\w*|payments?|payable|net|terms|install\w*|commission\w*|start[- ]?up|training|review\w*|returns?|restocking`;
const CUE = new RegExp(String.raw`\b(?:(${DELIVERY_CUE})|(${OTHER_CUE}))\b`, "gi");
/** Words either side of a duration that may label it, within its clause and not past a neighbouring duration. */
const CUE_WINDOW_WORDS = 6;
const WORDS_BEFORE = new RegExp(String.raw`(?:\S+\s*){0,${CUE_WINDOW_WORDS}}$`);
const WORDS_AFTER = new RegExp(String.raw`^\s*(?:\S+\s*){0,${CUE_WINDOW_WORDS}}`);

type Cue = "delivery" | "other";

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
 * The quote's clauses minus every sentence that reads as an instruction to the model, so injected figures
 * never count as support. Sentences split on newlines and full stops/semicolons; clauses further on commas.
 */
function evidenceClauses(text: string): string[] {
  return text
    .split(/\n|[.;](?=\s|$)/)
    .filter((sentence) => detectInjection(sentence).length === 0)
    .flatMap((sentence) => sentence.split(/,(?=\s|$)/))
    .map((c) => c.trim())
    .filter((c) => c !== "");
}

function cues(window: string): Cue[] {
  return [...window.matchAll(CUE)].map((m) => (m[1] !== undefined ? "delivery" : "other"));
}

/** A clause may support basis and stocked claims unless it only speaks of validity, warranty, payment or the like. */
const supportsTerms = (clause: string) => {
  const found = cues(clause);
  return found.includes("delivery") || !found.includes("other");
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Durations that read as delivery lead times. Each duration is labelled by the nearest cue in the words before
 * it, else the nearest cue after it; only a delivery cue makes it a candidate, so unlabelled durations never count.
 */
function leadTimeCandidates(clauses: readonly string[]): Mention[] {
  const mentions: Mention[] = [];
  for (const clause of clauses) {
    const found = [...clause.matchAll(LEAD_TIME)];
    found.forEach((m, i) => {
      const start = m.index;
      const end = start + m[0].length;
      const prevEnd = i > 0 ? found[i - 1]!.index + found[i - 1]![0].length : 0;
      const nextStart = i + 1 < found.length ? found[i + 1]!.index : clause.length;
      const before = cues(clause.slice(prevEnd, start).match(WORDS_BEFORE)![0]).at(-1);
      const after = cues(clause.slice(end, nextStart).match(WORDS_AFTER)![0])[0];
      if ((before ?? after) !== "delivery") return;

      const [phrase, a, b, weekUnit, dayKind] = m;
      const lo = Number(a);
      const hi = b === undefined ? lo : Number(b);
      if (!(lo > 0) || hi < lo) return;
      if (weekUnit) mentions.push({ phrase, lo, hi, unit: "weeks", days_per_week: null });
      else {
        const working = dayKind !== undefined && dayKind.toLowerCase() !== "calendar";
        const perWeek = working ? 5 : 7;
        mentions.push({ phrase, lo: round2(lo / perWeek), hi: round2(hi / perWeek), unit: working ? "working_days" : "calendar_days", days_per_week: perWeek });
      }
    });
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
  const evidence = clauses.filter(supportsTerms).join("\n");
  const mentions = leadTimeCandidates(clauses);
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
