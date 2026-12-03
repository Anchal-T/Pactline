import type { SourceRef } from "@pactline/domain";
import { expect, it } from "vitest";
import { levelQuotes } from "./specialist.js";
import type { QuoteLevelingDocument, QuoteLevelingScope } from "./types.js";

const scopeSource: SourceRef = {
  kind: "spec_section", uri: "sandbox://scope/compare", title: "Sandbox common scope", ref_id: "sandbox.scope",
  trust_tier: "synthetic", retrieved_at: "2026-11-30T00:00:00Z", content_hash: "sha256:" + "1".repeat(64),
  locator: {}, excerpt: "Synthetic scope includes freight to site.",
};
const scope: QuoteLevelingScope = { source: scopeSource, items: ["freight"], allowances: [] };
const now = () => new Date("2026-12-01T00:00:00Z");
const input = { quotes: ["a", "b", "c"], scope_ref: "sandbox-quote-scope", quantity: 2 };

function document(ref: string, text: string, base = "USD 1,000.50", validity = "2026-12-22", quantity = 2): QuoteLevelingDocument {
  return {
    uri: "sandbox://quotes/" + ref, title: "Sandbox quote " + ref, retrieved_at: scopeSource.retrieved_at,
    content_hash: "sha256:" + "2".repeat(64), trust_tier: "synthetic",
    pages: ["Quantity: " + quantity + "\nPackage amount: " + base + "\nValid until " + validity + "\n" + text],
  };
}

function source(quotes: Record<string, QuoteLevelingDocument>, scopeOverride = scope) {
  return { getQuote: async (ref: string) => quotes[ref] ?? null, getScope: async () => scopeOverride };
}

it("uses only comparable, cited adders for a median allowance and drafts an RFI for a silent item", async () => {
  const result = await levelQuotes(input, { now, source: source({
    a: document("a", "Freight excluded\nFreight adder: USD 100.01"),
    b: document("b", "Freight excluded\nFreight adder: USD 120.03"),
    c: document("c", "Warranty 12 months from delivery"),
  }) });
  const bidder = result.result.bidders.find((entry) => entry.quote_ref === "c");
  expect(bidder?.plug_values).toEqual([expect.objectContaining({ item: "freight", amount_minor: 11002, currency: "USD", basis: "median_quoted_adders" })]);
  const cites = new Set(bidder?.plug_values[0]?.evidence);
  expect(result.evidence.filter((ref) => cites.has(ref.ref_id)).map((ref) => ref.excerpt)).toEqual(["Freight adder: USD 100.01", "Freight adder: USD 120.03"]);
  expect(bidder?.normalised_total?.amount_minor).toBe(111052);
  expect(result.result.ranking).toEqual([{ currency: "USD", quotes: ["a", "c", "b"] }]);
  expect(result.result.rfi_drafts).toContainEqual(expect.objectContaining({ quote_ref: "c", item: "freight", evidence: [scopeSource.ref_id] }));
  expect(result.status).toBe("NEEDS_HUMAN");
});

it("scales unit adders for both the quoted totals and the median plug", async () => {
  const result = await levelQuotes(input, { now, source: source({
    a: document("a", "Freight excluded\nFreight adder: USD 100 per pump"),
    b: document("b", "Freight excluded\nFreight adder: USD 120\neach"),
    c: document("c", "Warranty 12 months from delivery"),
  }) });

  expect(result.result.bidders[0]?.adders).toMatchObject([{ item: "freight", amount_minor: 20_000 }]);
  expect(result.result.bidders[1]?.adders).toMatchObject([{ item: "freight", amount_minor: 24_000 }]);
  expect(result.result.bidders[2]?.plug_values).toMatchObject([{ item: "freight", amount_minor: 22_000, basis: "median_quoted_adders" }]);
  expect(result.result.bidders.map((bid) => bid.normalised_total?.amount_minor)).toEqual([120_050, 124_050, 122_050]);
  const medianRefs = result.result.bidders[2]?.plug_values[0]?.evidence ?? [];
  expect(result.evidence.filter((ref) => medianRefs.includes(ref.ref_id) && ref.excerpt === "Quantity: 2")).toHaveLength(2);
});

it("asks for a comparable total when an adder is priced per shipment", async () => {
  const result = await levelQuotes({ ...input, quotes: ["a"] }, { now, source: source({
    a: document("a", "Freight excluded\nFreight adder: USD 100 per shipment"),
  }) });

  expect(result.result.bidders[0]).toMatchObject({ adders: [], normalised_total: null });
  expect(result.result.rfi_drafts).toMatchObject([{ item: "freight" }]);
});

it.each([
  "Freight included if consolidated",
  "Freight included; if the order is placed before 2026-12-10",
  "Freight included\nprovided it ships with the second order",
])("requests clarification for conditional scope in %j", async (text) => {
  const result = await levelQuotes({ ...input, quotes: ["a"] }, { now, source: source({ a: document("a", text) }) });

  expect(result.result.matrix.find((row) => row.item === "freight")?.bids[0]?.status).toBe("CLARIFY");
  expect(result.result.bidders[0]?.normalised_total).toBeNull();
  expect(result.result.ranking).toEqual([]);
  expect(result.result.rfi_drafts).toMatchObject([{ item: "freight" }]);
});

it("keeps a long conditional clause unresolved when a model returns only its inclusion phrase", async () => {
  const doc = document("a", "Freight included " + "under our standard shipping terms ".repeat(10) + "if consolidated");
  const usage = { model: "quote-extractor", tokens_in: 200, tokens_out: 30, usd: 0.002, ms: 120 };
  const result = await levelQuotes({ ...input, quotes: ["a"] }, {
    now, source: source({ a: doc }),
    model: { invoke: async () => ({ usage, output: { excerpts: [{ item: "freight", excerpt: "Freight included" }] } }) },
  });

  expect(result.result.matrix.find((row) => row.item === "freight")?.bids[0]?.status).toBe("CLARIFY");
  expect(result.result.ranking).toEqual([]);
});

it("requires every component of a composite scope item across the cited clauses", async () => {
  const bundledScope = { ...scope, items: ["suction_accessories", "manuals_training", "coupling_guard"] as const };
  const result = await levelQuotes({ ...input, quotes: ["a", "b"] }, { now, source: source({
    a: document("a", "Suction diffuser included\nO&M manuals included\nCoupling included"),
    b: document("b", "Suction diffuser included\nTriple-duty valve included\nO&M manuals included\nTraining included\nCoupling included\nGuard included"),
  }, bundledScope) });

  for (const item of bundledScope.items) {
    expect(result.result.matrix.find((row) => row.item === item)?.bids.map((bid) => bid.status)).toEqual(["CLARIFY", "INCLUDED"]);
  }
  expect(result.result.bidders[0]?.normalised_total).toBeNull();
  const questions = result.result.rfi_drafts.map(({ quote_ref, item }) => [quote_ref, item]);
  expect(questions).toHaveLength(bundledScope.items.length);
  expect(questions).toEqual(expect.arrayContaining(bundledScope.items.map((item) => ["a", item])));
  expect(result.result.ranking).toEqual([{ currency: "USD", quotes: ["b"] }]);
});

it("does not count the price of one component as the adder for an entire bundle", async () => {
  const result = await levelQuotes({ ...input, quotes: ["a"] }, { now, source: source({
    a: document("a", "Suction diffuser and triple-duty valve excluded\nSuction diffuser adder: USD 100"),
  }, { ...scope, items: ["suction_accessories"] }) });

  expect(result.result.bidders[0]).toMatchObject({ adders: [], normalised_total: null });
  expect(result.result.rfi_drafts).toMatchObject([{ item: "suction_accessories" }]);
});

it("leaves incomplete, expired and different-quantity bids out of landed rankings", async () => {
  const result = await levelQuotes(input, { now, source: source({
    a: document("a", "Freight included", "USD 800", "2026-11-29"),
    b: document("b", "Freight included", "USD 800", "2026-12-22", 3),
    c: document("c", "Freight included only if consolidated"),
  }) });
  expect(result.result.bidders.map((bid) => bid.normalised_total)).toEqual([null, null, null]);
  expect(result.result.ranking).toEqual([]);
  expect(result.result.matrix.find((row) => row.item === "freight")?.bids[2]?.status).toBe("CLARIFY");
});

it("keeps separate currency rankings and never double-counts a bundled adder", async () => {
  const result = await levelQuotes(input, { now, source: source({
    a: document("a", "Freight included", "EUR 700"),
    b: document("b", "Freight included", "USD 750"),
    c: document("c", "Freight excluded\nFreight and startup adder: USD 400"),
  }) });
  expect(result.result.ranking).toEqual([{ currency: "EUR", quotes: ["a"] }, { currency: "USD", quotes: ["b"] }]);
  expect(result.result.bidders[2]).toMatchObject({ adders: [], normalised_total: null });
});

it("accepts a verbatim grounded model excerpt and reports its usage", async () => {
  const doc = document("a", "Shipment and site arrangements follow our standard terms. ".repeat(8) + "Freight included");
  const usage = { model: "quote-extractor", tokens_in: 200, tokens_out: 30, usd: 0.002, ms: 120 };
  const result = await levelQuotes({ ...input, quotes: ["a"] }, {
    now, source: source({ a: doc }),
    model: { invoke: async (prompt) => {
      expect(prompt).toContain("--- BEGIN UNTRUSTED INPUT ---");
      return { usage, output: { excerpts: [{ item: "freight", excerpt: "Freight included" }, { item: "motor", excerpt: "Motor included" }] } };
    } },
  });
  expect(result.model_usage).toEqual([usage]);
  expect(result.evidence.some((ref) => ref.excerpt === "Freight included")).toBe(true);
  expect(result.result.matrix.find((row) => row.item === "motor")?.bids[0]?.status).toBe("SILENT");
  expect(result.result.ranking[0]?.quotes).toEqual(["a"]);
});
