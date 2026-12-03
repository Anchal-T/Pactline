import { EXCERPT_MAX, type SourceRef } from "@pactline/domain";
import { z } from "zod";
import { QuoteBasisSchema } from "../lead-time/types.js";

export const pumpQuoteItems = [
  "motor", "vfd", "base_frame", "isolation_hardware", "anchor_bolts", "coupling_guard", "factory_testing", "freight", "unloading", "startup", "commissioning",
  "suction_accessories", "alignment", "spare_seals", "warranty", "taxes", "price_validity", "manuals_training", "lead_time_basis",
] as const;
export const PumpQuoteItemSchema = z.enum(pumpQuoteItems);
export type PumpQuoteItem = z.infer<typeof PumpQuoteItemSchema>;

const reference = z.string().trim().min(1).max(256);
const quantity = z.number().int().positive().max(100_000);
const evidence = z.array(z.string());
const status = z.enum(["INCLUDED", "EXCLUDED", "SILENT", "CLARIFY"]);
export type QuoteCellStatus = z.infer<typeof status>;

export const CurrencySchema = z.enum(["USD", "INR", "EUR", "GBP", "CAD", "AUD"]);
export const QuoteMoneySchema = z.object({ currency: CurrencySchema, amount_minor: z.number().int().nonnegative().max(1_000_000_000_000) }).strict();
export type QuoteMoney = z.infer<typeof QuoteMoneySchema>;
const CitedMoneySchema = QuoteMoneySchema.extend({ evidence });
const ItemCostSchema = CitedMoneySchema.extend({ item: PumpQuoteItemSchema });
const timestamp = z.string().datetime({ offset: true });

export const LevelQuotesInputSchema = z.object({
  quotes: z.array(reference).min(1).max(10).refine((refs) => refs.length === new Set(refs).size, "Each quote ref must be unique"),
  scope_ref: reference,
  quantity,
  case_id: z.string().min(1).nullable().optional(),
}).strict();
export type LevelQuotesInput = z.input<typeof LevelQuotesInputSchema>;

export const QuoteLevelingResultSchema = z.object({
  scope_ref: reference,
  quantity,
  taxonomy_version: z.literal("pump-package-v1"),
  comparison_basis: z.string().nullable(),
  matrix: z.array(z.object({
    item: PumpQuoteItemSchema,
    required_for_total: z.boolean(),
    bids: z.array(z.object({ quote_ref: reference, status, evidence }).strict()),
  }).strict()),
  bidders: z.array(z.object({
    quote_ref: reference,
    quoted_quantity: z.object({ value: quantity, evidence }).strict().nullable(),
    base_price: CitedMoneySchema.nullable(),
    adders: z.array(ItemCostSchema),
    exclusions: z.array(z.object({ item: PumpQuoteItemSchema, evidence }).strict()),
    qualifications: z.array(z.object({ item: PumpQuoteItemSchema, evidence }).strict()),
    plug_values: z.array(ItemCostSchema.extend({ basis: z.enum(["documented_allowance", "median_quoted_adders"]) })),
    normalised_total: CitedMoneySchema.extend({ amount_minor: z.number().int().nonnegative().safe() }).nullable(),
    validity_until: z.object({ value: timestamp, evidence }).strict().nullable(),
    lead_time_basis: z.object({ value: QuoteBasisSchema, evidence }).strict().nullable(),
    blockers: z.array(z.string()),
  }).strict()),
  ranking: z.array(z.object({ currency: CurrencySchema, quotes: z.array(reference) }).strict()),
  rfi_drafts: z.array(z.object({
    quote_ref: reference, item: PumpQuoteItemSchema.nullable(), question: z.string().min(1), evidence,
  }).strict()),
  latency_ms: z.number().nonnegative(),
}).strict();
export type QuoteLevelingResult = z.output<typeof QuoteLevelingResultSchema>;

export const QuoteScopeDefinitionSchema = z.object({
  basis: z.string().trim().min(1).max(EXCERPT_MAX),
  items: z.array(PumpQuoteItemSchema).min(1).refine((items) => items.length === new Set(items).size),
  allowances: z.array(QuoteMoneySchema.extend({ item: PumpQuoteItemSchema, quantity, basis: z.string().trim().min(1).max(EXCERPT_MAX) })).default([]),
}).strict().superRefine(({ items, allowances }, ctx) => {
  const keys = new Set<string>();
  allowances.forEach((allowance, index) => {
    const key = [allowance.item, allowance.currency, allowance.quantity].join(":");
    if (!items.includes(allowance.item) || keys.has(key)) {
      ctx.addIssue({ code: "custom", path: ["allowances", index], message: "Each allowance must be unique and cover an item in the comparison scope" });
    }
    keys.add(key);
  });
});

export interface QuoteLevelingDocument {
  uri: string;
  title: string;
  retrieved_at: string;
  content_hash: string;
  trust_tier: "vendor_claim" | "synthetic";
  pages: readonly string[];
}

export interface QuoteLevelingScope {
  source: SourceRef;
  items: readonly PumpQuoteItem[];
  allowances: ReadonlyArray<QuoteMoney & { item: PumpQuoteItem; quantity: number; source: SourceRef }>;
}
