import { EXCERPT_MAX, normalizeText, type ModelUsage, type SourceRef } from "@pactline/domain";
import { sha256Hex } from "@pactline/domain/server";
import { z } from "zod";
import { assertModelSchema, runExtractions, structuredExtractionModel, type ExtractionModel } from "../framework/k-run-extraction.js";
import { createChatModel, loadModelConfig, quarantinePrompt } from "../framework/langchain-adapter.js";
import { detectInjection } from "../investigation/extraction/injection-detector.js";
import type { QuoteBasis } from "../lead-time/types.js";
import { CurrencySchema, PumpQuoteItemSchema, QuoteMoneySchema, pumpQuoteItems, type PumpQuoteItem, type QuoteCellStatus, type QuoteLevelingDocument, type QuoteMoney } from "./types.js";

const taxonomy: Record<PumpQuoteItem, { label: string; components: readonly RegExp[] }> = {
  motor: { label: "motor", components: [/\bmotors?\b/i] },
  vfd: { label: "variable-frequency drive", components: [/\bVFDs?\b|variable[- ]frequency drive|harmonic filter/i] },
  base_frame: { label: "base frame or baseplate", components: [/\bbase[ -]?(?:frame|plate)\b|inertia base/i] },
  isolation_hardware: { label: "isolation hardware", components: [/anti-vibration mount|flexible connector|vibration isolation/i] },
  anchor_bolts: { label: "anchor bolts", components: [/\banchor(?:age| bolts?)\b/i] },
  coupling_guard: { label: "coupling and guard", components: [/\bcouplings?\b/i, /\bguards?\b/i] },
  factory_testing: { label: "factory performance testing", components: [/\bfactory (?:performance )?test(?:s|ing)?\b|witness (?:grade|test)/i] },
  freight: { label: "freight to site", components: [/\bfreight\b|\bFOB\b/i] },
  unloading: { label: "site unloading", components: [/\bunloading\b/i] },
  startup: { label: "site start-up", components: [/\bstart[ -]?up\b/i] },
  commissioning: { label: "commissioning", components: [/\bcommissioning\b/i] },
  suction_accessories: { label: "suction diffuser and triple-duty valve", components: [/\bsuction diffusers?\b/i, /\btriple[ -]duty valves?\b/i] },
  alignment: { label: "laser alignment", components: [/\balignment\b/i] },
  spare_seals: { label: "spare mechanical seals", components: [/spare(?: mechanical)? seals?/i] },
  warranty: { label: "warranty term and start date", components: [/\bwarranty\b/i] },
  taxes: { label: "taxes and GST", components: [/\b(?:tax(?:es)?|GST|VAT)\b/i] },
  price_validity: { label: "quote validity and escalation terms", components: [/\bvalid(?:ity)?\b|\bexpir\w*\b|\bescalation\b/i] },
  manuals_training: { label: "O&M manuals and training", components: [/(?:O&M|operation and maintenance) manuals?/i, /\btraining\b/i] },
  lead_time_basis: { label: "lead-time counting basis", components: [/\blead[ -]time\b|\bARO\b|after (?:approved )?submittal/i] },
};

export const quoteItemLabel = (item: PumpQuoteItem): string => taxonomy[item].label;
const matchesItem = (item: PumpQuoteItem, text: string): boolean => taxonomy[item].components.some((pattern) => pattern.test(text));

interface Cited<T> { value: T; ref: SourceRef }
interface Clause { text: string; page: number; row: number }
interface Cell { status: QuoteCellStatus; refs: SourceRef[] }
type QuotePrice = QuoteMoney & { basis: "package" | "unit" };
export interface InspectedQuote {
  cells: Map<PumpQuoteItem, Cell>;
  adders: Map<PumpQuoteItem, Cited<QuotePrice>>;
  base: Cited<QuoteMoney> | null;
  quantity: Cited<number> | null;
  validity: Cited<string> | null;
  leadTimeBasis: Cited<QuoteBasis> | null;
  usage: ModelUsage[];
  injectionSuspected: boolean;
  modelUnavailable: boolean;
}

const currencyPattern = /\b(USD|INR|EUR|GBP|CAD|AUD)\s+((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?!\d|[.,]\d)/gi;
const basePattern = /(?:^|\|)\s*(?:indicative\s+)?(?:(?:package|quote) (?:amount|price|total)|(?:grand )?total(?: price)?|(?:base|bid|quoted) price)\s*[:=]/i;
const quantityPattern = /(?:^|\|)\s*(?:quoted )?(?:quantity|qty)\s*[:=]\s*(\d+)(?!\d|[.,]\d)/i;
const validityPattern = /\b(?:validity (?:through|until)|valid (?:through|until)|expires(?: on| at)?)\s*:?\s*(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?)(?![\dT:])/i;
const timestamp = z.string().datetime({ offset: true });
const adderPattern = /\badd[- ]?on\b|\badder\b|\badditional (?:charge|cost)\b|\bseparately priced\b/i;
const exclusionPattern = /\b(?:excluded?|excluding|not included|by others|omitted)\b/i;
const inclusionPattern = /\b(?:included|includes|in scope|at no (?:extra|additional) charge)\b/i;
const conditionPattern = /\b(?:if|unless|when|subject to|assuming|provided (?:that|it|the|you|we)|(?:conditional|contingent) (?:on|upon)|only (?:with|for|on|after)|depending on)\b/i;
const continuation = `(?:${conditionPattern.source}|\\b(?:per|each|apiece|ea)\\b|/\\s*\\w)`;
const startsContinuation = new RegExp("^" + continuation, "i");
const clauseSeparator = new RegExp(";(?!\\s*" + continuation + ")\\s*", "i");
const uncertainPattern = new RegExp(/\b(?:TBD|TBC|pending|optional|not specified|to be confirmed|included only)\b/.source + "|" + conditionPattern.source, "i");
const unitPricePattern = /\bper[-\s]+(?:pump|unit)s?\b|\/\s*(?:ea|pumps?|units?)\b|\beach\s+(?:pump|unit)\b|\b(?:each|apiece|ea)\b(?=\s*(?:[.,;)]|$))/gi;
const packagePricePattern = /\bper\s+(?:quote|order)\b/gi;
const unsupportedPriceBasis = /\b(?:per|each|apiece|ea|unit[- ]price)\b|\d\s*\/\s*\w/i;

const excerptSchema = z.object({
  excerpts: z.array(z.object({ item: PumpQuoteItemSchema, excerpt: z.string().trim().min(1).max(EXCERPT_MAX) }).strict()).max(32),
}).strict();
const extractionSchema = "quote_leveling_excerpts";

export function chatQuoteLevelingModel(): ExtractionModel {
  return structuredExtractionModel(createChatModel(loadModelConfig().extraction), excerptSchema, extractionSchema);
}

export async function inspectQuote(
  quoteRef: string,
  document: QuoteLevelingDocument,
  model?: ExtractionModel,
): Promise<InspectedQuote> {
  const lines = document.pages.flatMap((page, index) => page.split(/\r?\n/)
    .map((text, row) => ({ text: text.trim(), page: index + 1, row }))
    .filter(({ text }) => text));
  const readable = lines.filter(({ text }) => detectInjection(text).length === 0);
  const injectionSuspected = readable.length < lines.length;
  const joinedLines: Clause[] = [];
  for (const [index, line] of readable.entries()) {
    const previous = readable[index - 1];
    if (previous?.page === line.page && previous.row + 1 === line.row && startsContinuation.test(line.text)) {
      joinedLines[joinedLines.length - 1]!.text += "\n" + line.text;
    } else joinedLines.push({ ...line });
  }
  const clauses = joinedLines.flatMap((line) => line.text.split(clauseSeparator).map((text) => ({ ...line, text: text.trim() })));
  const bounded = clauses.filter(({ text }) => text.length > 0 && text.length <= EXCERPT_MAX);
  const longConditions = clauses.filter(({ text }) => text.length > EXCERPT_MAX && conditionPattern.test(text));
  const cite = (clause: Clause): SourceRef => ({
    ref_id: "s8.quote." + sha256Hex(JSON.stringify([quoteRef, clause.page, clause.row, clause.text])),
    kind: "quote",
    uri: document.uri,
    title: document.title,
    retrieved_at: document.retrieved_at,
    content_hash: document.content_hash,
    locator: { page: clause.page, row: clause.row },
    excerpt: clause.text,
    trust_tier: document.trust_tier,
  });
  const base = consistentValue(bounded, cite, (text) => {
    if (!basePattern.test(text) || uncertainPattern.test(text)) return null;
    const price = readPrice(text);
    return price?.basis === "package" ? { currency: price.currency, amount_minor: price.amount_minor } : null;
  });
  const quantity = consistentValue(bounded, cite, (text) => {
    const value = Number(text.match(quantityPattern)?.[1]);
    return Number.isInteger(value) && value > 0 && value <= 100_000 ? value : null;
  });
  const validity = consistentValue(bounded, cite, readValidity);
  const leadTimeBasis = consistentValue(bounded, cite, readLeadTimeBasis);

  let usage: ModelUsage[] = [];
  let modelUnavailable = false;
  const extra = new Map<PumpQuoteItem, Clause[]>();
  if (model && !injectionSuspected && clauses.some(({ text }) => text.length > EXCERPT_MAX)) {
    assertModelSchema(model, extractionSchema);
    const text = readable.map((line) => line.text).join("\n").slice(0, 40_000);
    const instruction = "Find verbatim quote clauses about these pump-package scope items: "
      + pumpQuoteItems.join(", ") + ". Return excerpts containing the item's actual terms. Omit missing items.";
    const result = await runExtractions(model, excerptSchema, quarantinePrompt(text, instruction), 1).catch(() => null);
    modelUnavailable = !result || !result.outputs[0];
    usage = result?.usage ?? [];
    for (const { item, excerpt } of result?.outputs[0]?.excerpts ?? []) {
      const matches = clauses.filter((clause) => clause.text.includes(excerpt));
      const clause = matches[0];
      if (matches.length !== 1 || !clause || clause.text.length <= EXCERPT_MAX || !matchesItem(item, excerpt) || adderPattern.test(clause.text)) continue;
      // A short citation may not hide a condition elsewhere in the same clause.
      const state = cellState(item, excerpt);
      if (state !== "CLARIFY" && state === cellState(item, clause.text)) {
        extra.set(item, [...(extra.get(item) ?? []), { ...clause, text: excerpt }]);
      }
    }
  }

  const cells = new Map<PumpQuoteItem, Cell>();
  const adders = new Map<PumpQuoteItem, Cited<QuotePrice>>();
  for (const item of pumpQuoteItems) {
    const matching = bounded.filter(({ text }) => matchesItem(item, text));
    const statements = [...matching.filter(({ text }) => !adderPattern.test(text)), ...(extra.get(item) ?? [])];
    const states = new Set(statements.map(({ text }) => cellState(item, text)));
    const complete = taxonomy[item].components.every((pattern) => statements.some(({ text }) => pattern.test(text)));
    const refs = [...new Map(statements.map((clause) => {
      const ref = cite(clause);
      return [ref.ref_id, ref];
    })).values()];
    const needsClarification = longConditions.some(({ text }) => matchesItem(item, text))
      || states.size > 1 || (states.size === 1 && !complete);
    const status = needsClarification ? "CLARIFY" : states.values().next().value ?? "SILENT";
    cells.set(item, { status, refs });
    const adder = consistentValue(matching, cite, (text) => adderPattern.test(text) && !uncertainPattern.test(text)
      && taxonomy[item].components.every((pattern) => pattern.test(text))
      && pumpQuoteItems.filter((candidate) => matchesItem(candidate, text)).length === 1 ? readPrice(text) : null);
    if (adder) adders.set(item, adder);
  }
  return { cells, adders, base, quantity, validity, leadTimeBasis, usage, injectionSuspected, modelUnavailable };
}

function consistentValue<T>(clauses: Clause[], cite: (clause: Clause) => SourceRef, read: (text: string) => T | null): Cited<T> | null {
  const candidates = new Map<string, Cited<T>>();
  for (const clause of clauses) {
    const value = read(clause.text);
    if (value !== null) candidates.set(JSON.stringify(value), { value, ref: cite(clause) });
  }
  return candidates.size === 1 ? candidates.values().next().value ?? null : null;
}

function readMoney(text: string): QuoteMoney | null {
  const candidates = [...text.matchAll(currencyPattern)];
  if (candidates.length !== 1) return null;
  const currency = CurrencySchema.parse(candidates[0]?.[1]?.toUpperCase());
  const [whole, cents = ""] = candidates[0]?.[2]?.replaceAll(",", "").split(".") ?? [];
  const result = QuoteMoneySchema.safeParse({ currency, amount_minor: Number(whole) * 100 + Number(cents.padEnd(2, "0")) });
  return result.success ? result.data : null;
}

function readPrice(text: string): QuotePrice | null {
  const money = readMoney(text);
  const withoutUnits = text.replace(unitPricePattern, "");
  if (!money || unsupportedPriceBasis.test(withoutUnits.replace(packagePricePattern, ""))) return null;
  return { ...money, basis: withoutUnits === text ? "package" : "unit" };
}

function readValidity(text: string): string | null {
  const date = text.match(validityPattern)?.[1];
  if (!date) return null;
  const expiry = date.length === 10 ? date + "T23:59:59.999Z" : date;
  return timestamp.safeParse(expiry).success ? expiry : null;
}

function readLeadTimeBasis(text: string): QuoteBasis | null {
  if (!/\blead[ -]time\b|\bdelivery\b|\bship(?:ment|ping)?\b|\bARO\b/i.test(text)) return null;
  if (/\bARO\b|after receipt of (?:the )?(?:order|purchase order|PO)\b/i.test(text)) return "ARO";
  if (/after approved submittals?|after (?:submittal|drawing) approval/i.test(text)) return "after_approved_submittal";
  if (/\bEXW\b|\bex[- ]works\b|\bFOB factory\b/i.test(text)) return "ex_works";
  return null;
}

function cellState(item: PumpQuoteItem, text: string): Exclude<QuoteCellStatus, "SILENT"> {
  if (uncertainPattern.test(text) || /\b(?:not|without)\b/i.test(text.replace(/\bnot included\b/gi, ""))) return "CLARIFY";
  const positive = inclusionPattern.test(text.replace(/\bnot included\b/gi, ""));
  const negative = exclusionPattern.test(text);
  if (positive && negative) return "CLARIFY";
  if (negative) return "EXCLUDED";
  if (positive) return "INCLUDED";
  if (item === "warranty" && /\b\d+\s*(?:months?|years?)\b/i.test(text)) return "INCLUDED";
  if (item === "price_validity" && readValidity(text)) return "INCLUDED";
  if (item === "lead_time_basis" && readLeadTimeBasis(text)) return "INCLUDED";
  return "CLARIFY";
}
