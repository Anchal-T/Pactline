// S5 Lead-Time Forecast — shared contract (docs/03 S5). Core, quote extractor, prior registry and specialist build on these.
import { z } from "zod";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

export const REGIMES = ["STOCKED", "ETO"] as const;
export const RegimeSchema = z.enum(REGIMES);
export type Regime = z.infer<typeof RegimeSchema>;

/** What a quoted lead time is counted from. `unstated` when the quote does not say. */
export const QUOTE_BASES = ["ARO", "after_approved_submittal", "ex_works", "unstated"] as const;
export const QuoteBasisSchema = z.enum(QUOTE_BASES);
export type QuoteBasis = z.infer<typeof QuoteBasisSchema>;

/** Narrow quarantine schema for a vendor quote's lead-time line. */
export const QuoteLeadTimeExtractionSchema = z
  .object({
    lead_time_weeks_min: z.number().positive().max(260).nullable(),
    lead_time_weeks_max: z.number().positive().max(260).nullable(),
    basis: QuoteBasisSchema,
    stocked_claim: z.boolean().nullable(),
  })
  .strict()
  .refine((q) => q.lead_time_weeks_min === null || q.lead_time_weeks_max === null || q.lead_time_weeks_min <= q.lead_time_weeks_max, {
    message: "lead_time_weeks_min must not exceed lead_time_weeks_max",
  })
  .describe("quote_lead_time_extraction");
export type QuoteLeadTimeExtraction = z.infer<typeof QuoteLeadTimeExtractionSchema>;

/** One calibration pair: what the vendor promised vs. what happened, in days. Synthetic rows are labelled so. */
export const CalibrationPairSchema = z
  .object({
    record_id: z.string().min(1),
    label: z.enum(["SYNTHETIC", "OBSERVED"]),
    observed_date: isoDate,
    promised_lead_days: z.number().int().positive(),
    actual_lead_days: z.number().int().positive(),
  })
  .strict();
export type CalibrationPair = z.infer<typeof CalibrationPairSchema>;

/**
 * A dated market-report lead-time range. Only entries whose excerpt was fetched verbatim from the source
 * (`verified: true`, with content hash) may enter the prior; anything else is listed but never used.
 */
export const MarketReportPriorSchema = z
  .object({
    ref_id: z.string().min(1),
    publisher: z.string().min(1),
    title: z.string().min(1),
    uri: z.string().url(),
    published: z.string().min(4),
    retrieved_at: z.string().datetime({ offset: true }),
    content_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/).nullable(),
    locator: z.object({ section: z.string().min(1).optional(), page: z.number().int().positive().optional() }).strict(),
    excerpt: z.string().max(300),
    /** What the range covers, e.g. "hvac_equipment". Pump-specific only when the source says pumps. */
    category: z.string().min(1),
    pump_specific: z.boolean(),
    range_weeks: z.object({ lo: z.number().positive(), hi: z.number().positive() }).strict().nullable(),
    verified: z.boolean(),
  })
  .strict();
export type MarketReportPrior = z.infer<typeof MarketReportPriorSchema>;

export const IntervalSchema = z.object({ lo: z.number().nonnegative(), hi: z.number().nonnegative(), coverage: z.number().gt(0).lt(1) }).strict();
export type Interval = z.infer<typeof IntervalSchema>;

export const LeadTimeForecastSchema = z
  .object({
    regime: RegimeSchema,
    /** Null when there is no quote and no usable prior: the forecast abstains rather than guessing. */
    p50_weeks: z.number().nonnegative().nullable(),
    interval_80: IntervalSchema.nullable(),
    interval_95: IntervalSchema.nullable(),
    p_by_date: z.object({ date: isoDate, p: z.number().min(0).max(1) }).strict().nullable(),
    basis: QuoteBasisSchema,
    source: z.enum(["quote_conformal", "market_prior", "none"]),
    drivers: z.array(z.string().min(1)),
    vendor_adjustment: z
      .object({ slip_ratio: z.number().min(0).max(1).nullable(), mean_slip_days: z.number().nullable(), n: z.number().int().nonnegative(), applied: z.boolean() })
      .strict(),
    calibration: z
      .object({
        n: z.number().int().nonnegative(),
        synthetic: z.boolean(),
        /** Empirical coverage on the held-out set, measured, never assumed. */
        heldout_coverage_80: z.number().min(0).max(1).nullable(),
        heldout_coverage_95: z.number().min(0).max(1).nullable(),
        heldout_n: z.number().int().nonnegative(),
      })
      .strict(),
    priors_used: z.array(z.string().min(1)),
    priors_excluded: z.array(z.object({ ref_id: z.string().min(1), reason: z.string().min(1) }).strict()),
    low_information: z.boolean(),
  })
  .strict();
export type LeadTimeForecast = z.infer<typeof LeadTimeForecastSchema>;
