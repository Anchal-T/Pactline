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
