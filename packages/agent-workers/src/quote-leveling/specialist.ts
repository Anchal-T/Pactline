import { performance } from "node:perf_hooks";
import { specialistResultSchema, type SourceRef, type SpecialistResult } from "@pactline/domain";
import { idempotencyKey } from "@pactline/domain/server";
import { contentDigest } from "../framework/content-digest.js";
import type { ExtractionModel } from "../framework/k-run-extraction.js";
import { unpricedModels } from "../framework/model-pricing.js";
import { newRunId } from "../investigation/specialist.js";
import { inspectQuote, quoteItemLabel, type InspectedQuote } from "./extract.js";
import { LevelQuotesInputSchema, QuoteLevelingResultSchema, QuoteMoneySchema, pumpQuoteItems, type LevelQuotesInput, type PumpQuoteItem, type QuoteLevelingDocument, type QuoteLevelingResult, type QuoteLevelingScope, type QuoteMoney } from "./types.js";

const specialist = "quote_leveling";
const version = "1.0.0";
const envelopeSchema = specialistResultSchema(QuoteLevelingResultSchema);
type Bid = QuoteLevelingResult["bidders"][number];
type Rfi = QuoteLevelingResult["rfi_drafts"][number];
type Quote = { ref: string; document: QuoteLevelingDocument | null; inspected: InspectedQuote | null };

export interface QuoteLevelingSource {
  getQuote(ref: string): Promise<QuoteLevelingDocument | null>;
  getScope(ref: string): Promise<QuoteLevelingScope | null>;
}

export interface LevelQuotesDeps {
  source: QuoteLevelingSource;
  now: () => Date;
  model?: ExtractionModel;
}

export async function levelQuotes(rawInput: LevelQuotesInput, deps: LevelQuotesDeps): Promise<SpecialistResult<QuoteLevelingResult>> {
  const started = performance.now();
  const input = LevelQuotesInputSchema.parse(rawInput);
  const now = deps.now();
  const [scope, quotes] = await Promise.all([
    deps.source.getScope(input.scope_ref),
    Promise.all(input.quotes.map(async (ref): Promise<Quote> => {
      const document = await deps.source.getQuote(ref);
      return { ref, document, inspected: document ? await inspectQuote(ref, document, deps.model) : null };
    })),
  ]);
  const evidence = new Map<string, SourceRef>();
  const cite = (refs: SourceRef[]): string[] => {
    for (const ref of refs) evidence.set(ref.ref_id, ref);
    return [...new Set(refs.map((ref) => ref.ref_id))];
  };
  const scopeRefs = scope ? cite([scope.source]) : [];
  const rfiDrafts: Rfi[] = [];
  const bidders = quotes.map((quote): Bid => {
    const inspection = quote.inspected;
    const quoteRef = quote.ref;
    const base = inspection?.base;
    const quotedQuantity = inspection?.quantity;
    const validity = inspection?.validity;
    const leadTime = inspection?.leadTimeBasis;
    const ask = (question: string, item: PumpQuoteItem | null, refs: string[]): void => {
      rfiDrafts.push({ quote_ref: quoteRef, item, question, evidence: [...new Set([...scopeRefs, ...refs])] });
    };
    const bid: Bid = {
      quote_ref: quoteRef,
      base_price: base ? { ...base.value, evidence: cite([base.ref]) } : null,
      quoted_quantity: quotedQuantity ? { value: quotedQuantity.value, evidence: cite([quotedQuantity.ref]) } : null,
      validity_until: validity ? { value: validity.value, evidence: cite([validity.ref]) } : null,
      lead_time_basis: leadTime ? { value: leadTime.value, evidence: cite([leadTime.ref]) } : null,
      adders: [], exclusions: [], qualifications: [], plug_values: [], normalised_total: null, blockers: [],
    };
    if (!scope) bid.blockers.push("The comparison scope is unavailable.");
    if (!inspection) {
      bid.blockers.push("The quote PDF is unavailable or unreadable.");
      ask("Please provide a searchable copy of this quote with its scope and pricing.", null, []);
      return bid;
    }
    if (inspection.injectionSuspected) bid.blockers.push("The quote contains text directed at the system and needs review.");
    if (!base) {
      bid.blockers.push("A single base package price and supported currency could not be verified.");
      ask("Please confirm the total package price and currency.", null, []);
    }
    if (quotedQuantity?.value !== input.quantity) {
      bid.blockers.push("The quoted quantity has not been confirmed for the comparison.");
      ask("Please confirm the total package price for " + input.quantity + " units.", null, bid.quoted_quantity?.evidence ?? []);
    }
    if (!validity || Date.parse(validity.value) <= now.getTime()) {
      bid.blockers.push(validity ? "The quote has expired." : "The quote validity is unknown.");
      ask("Please confirm the date through which this pricing is valid.", "price_validity", bid.validity_until?.evidence ?? []);
    }

    const includedRefs: string[] = [];
    for (const [item, cell] of inspection.cells) {
      const refs = cite(cell.refs);
      if (cell.status === "EXCLUDED") bid.exclusions.push({ item, evidence: refs });
      if (cell.status === "CLARIFY") bid.qualifications.push({ item, evidence: refs });
      if (!scope?.items.includes(item)) continue;
      if (cell.status === "INCLUDED") {
        includedRefs.push(...refs);
        continue;
      }
      const label = quoteItemLabel(item);
      const adder = normalisedAdder(inspection, item, input.quantity);
      const hasComparableAdder = base && adder && adder.value.currency === base.value.currency;
      if (cell.status === "SILENT" || cell.status === "CLARIFY") {
        ask("Please confirm whether " + label + " is included for " + input.quantity + " units, and quote it separately if excluded.", item, refs);
      } else if (!hasComparableAdder) {
        ask("The quote excludes " + label + ". Please provide a separate price for " + input.quantity + " units.", item, refs);
      }
      if (cell.status !== "CLARIFY" && hasComparableAdder) {
        bid.adders.push({ item, ...adder.value, evidence: cite([...adder.refs, ...cell.refs]) });
        continue;
      }
      const plug = cell.status !== "CLARIFY" && base
        ? plugValue(item, base.value.currency, input.quantity, quoteRef, scope, quotes, now)
        : null;
      if (plug) bid.plug_values.push({ item, ...plug.money, basis: plug.basis, evidence: cite([...plug.refs, ...cell.refs]) });
      else bid.blockers.push("Comparable pricing is missing for " + label + ".");
    }
    if (base && quotedQuantity && validity && bid.blockers.length === 0) {
      const costs = [...bid.adders, ...bid.plug_values];
      bid.normalised_total = {
        currency: base.value.currency,
        amount_minor: base.value.amount_minor + costs.reduce((total, cost) => total + cost.amount_minor, 0),
        evidence: [...new Set([...scopeRefs, ...includedRefs, ...cite([base.ref, quotedQuantity.ref, validity.ref]), ...costs.flatMap((cost) => cost.evidence)])],
      };
    }
    return bid;
  });

  const matrix = pumpQuoteItems.map((item) => ({
    item,
    required_for_total: scope?.items.includes(item) ?? false,
    bids: quotes.map(({ ref, inspected }) => {
      const cell = inspected?.cells.get(item);
      return { quote_ref: ref, status: cell?.status ?? "SILENT" as const, evidence: cell ? cite(cell.refs) : [] };
    }),
  }));
  const comparable = bidders.flatMap((bid) => bid.normalised_total ? [{ ref: bid.quote_ref, ...bid.normalised_total }] : []);
  const ranking = [...new Set(comparable.map((cost) => cost.currency))].sort().map((currency) => ({
    currency,
    quotes: comparable.filter((cost) => cost.currency === currency)
      .sort((a, b) => a.amount_minor - b.amount_minor || a.ref.localeCompare(b.ref)).map((cost) => cost.ref),
  }));
  const needsReview = !scope || rfiDrafts.length > 0 || bidders.some((bid) => bid.blockers.length > 0);
  const hasInjection = quotes.some(({ inspected }) => inspected?.injectionSuspected);
  const modelUsage = quotes.flatMap(({ inspected }) => inspected?.usage ?? []);
  const evidenceList = [...evidence.values()];
  const scopeDigest = scope ? contentDigest([scope]) : "missing";
  return envelopeSchema.parse({
    specialist,
    version,
    run_id: newRunId(now.getTime()),
    case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({ specialist, version, input: { ...input, scopeDigest, quotes: quotes.map(({ ref, document, inspected }) => ({
      ref, hash: document?.content_hash, expired: inspected?.validity ? Date.parse(inspected.validity.value) <= now.getTime() : null,
    })) } }),
    status: needsReview ? "NEEDS_HUMAN" : "OK",
    result: {
      scope_ref: input.scope_ref, quantity: input.quantity, taxonomy_version: "pump-package-v1", comparison_basis: scope?.source.excerpt ?? null,
      matrix, bidders, ranking, rfi_drafts: rfiDrafts, latency_ms: performance.now() - started,
    },
    findings: [],
    confidence: {
      score: comparable.length / quotes.length,
      method: "evidence_coverage",
      tier: comparable.length ? "POSSIBLE" : "INSUFFICIENT_EVIDENCE",
      evidence_coverage: 0,
      reason: "Fraction of submitted quotes with a landed estimate. Vendor prices and allowances require procurement review.",
    },
    evidence: evidenceList,
    handoff: needsReview ? {
      reason_code: hasInjection ? "INJECTION_SUSPECTED" : "MISSING_EVIDENCE",
      question: scope ? "Can procurement resolve the listed quote blockers and scope questions?" : "Can procurement provide the referenced common bid scope?",
      options: [{ id: "review_quotes", label: "Review quotes and RFI drafts", effect: "Confirm the quoted scope, validity and commercial terms." }],
      required_role: "PROCUREMENT_MANAGER",
      due_by: new Date(now.getTime() + 86_400_000).toISOString(),
      blocking: true,
      context_refs: [...scopeRefs, ...new Set(rfiDrafts.flatMap((rfi) => rfi.evidence).filter((ref) => !scopeRefs.includes(ref)))],
    } : null,
    next_suggested: [],
    assumptions: [
      "A landed estimate uses the stated comparison scope and the requested quantity, in the quote's currency.",
      "Plug values are comparison estimates and RFI drafts require review.",
      ...quotes.filter(({ inspected }) => inspected?.modelUnavailable).map(({ ref }) => "Model extraction was unavailable for quote " + ref + "."),
      ...unpricedModels(modelUsage).map((model) => "Model cost not priced for " + model),
    ],
    input_versions: { requirement_rev: input.scope_ref, quote_scope: scopeDigest },
    generated_at: now.toISOString(),
    model_usage: modelUsage,
    assertions: [],
  });
}

function normalisedAdder(quote: InspectedQuote, item: PumpQuoteItem, quantity: number) {
  const adder = quote.adders.get(item);
  if (!adder || quote.quantity?.value !== quantity) return null;
  const { currency, amount_minor, basis } = adder.value;
  const value = QuoteMoneySchema.safeParse({ currency, amount_minor: basis === "unit" ? amount_minor * quantity : amount_minor });
  const refs = basis === "unit" ? [adder.ref, quote.quantity.ref] : [adder.ref];
  return value.success ? { value: value.data, refs } : null;
}

function plugValue(
  item: PumpQuoteItem, currency: QuoteMoney["currency"], quantity: number, quoteRef: string,
  scope: QuoteLevelingScope, quotes: Quote[], now: Date,
): { money: QuoteMoney; basis: "documented_allowance" | "median_quoted_adders"; refs: SourceRef[] } | null {
  const allowance = scope.allowances.find((entry) => entry.item === item && entry.currency === currency && entry.quantity === quantity);
  if (allowance) return { money: { currency, amount_minor: allowance.amount_minor }, basis: "documented_allowance", refs: [allowance.source] };
  const match = quotes.flatMap(({ ref, inspected }) => {
    if (ref === quoteRef || !inspected || inspected.injectionSuspected || inspected.cells.get(item)?.status === "CLARIFY"
      || inspected.base?.value.currency !== currency || !inspected.validity || Date.parse(inspected.validity.value) <= now.getTime()) return [];
    const adder = normalisedAdder(inspected, item, quantity);
    return adder?.value.currency === currency ? [adder] : [];
  }).sort((a, b) => a.value.amount_minor - b.value.amount_minor);
  if (match.length < 2) return null;
  const middle = Math.floor(match.length / 2);
  const amount = match.length % 2 === 1 ? match[middle]!.value.amount_minor
    : Math.round((match[middle - 1]!.value.amount_minor + match[middle]!.value.amount_minor) / 2);
  return { money: { currency, amount_minor: amount }, basis: "median_quoted_adders", refs: match.flatMap(({ refs }) => refs) };
}
