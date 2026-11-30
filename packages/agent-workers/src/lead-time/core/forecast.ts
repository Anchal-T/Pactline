import { daysBetweenDates } from "../../investigation/core/timeline.js";
import type { DeliveryOutcome } from "../../investigation/types.js";
import {
  LeadTimeForecastSchema,
  type CalibrationPair,
  type Interval,
  type LeadTimeForecast,
  type MarketReportPrior,
  type QuoteBasis,
} from "../types.js";
import {
  CONFORMAL_COVERAGES,
  conformalResidualBounds,
  evaluateCoverage,
  median,
  minPairsForCoverage,
  probabilityWithin,
  sortedResiduals,
  type ConformalCoverage,
} from "./conformal.js";
import { buildMixturePrior } from "./prior.js";
import { classifyRegime, type ConfigFlags } from "./regime.js";
import { vendorShift } from "./vendor.js";

export interface QuoteInput {
  weeks_min: number | null;
  weeks_max: number | null;
  basis: QuoteBasis;
  stocked_claim?: boolean | null;
}

export interface LeadTimeForecastInput {
  quote?: QuoteInput | null;
  config_flags: ConfigFlags;
  vendor_history: readonly DeliveryOutcome[];
  calibration: readonly CalibrationPair[];
  /** Evaluation-only: scored against intervals fitted on `calibration`, never fitted on. */
  heldout?: readonly CalibrationPair[];
  priors: readonly MarketReportPrior[];
  order_date?: string | null;
  need_by_date?: string | null;
}

/** Spec handoff rule: an 80% interval wider than this multiple of p50 is low information. */
export const LOW_INFORMATION_WIDTH_RATIO = 3;

const SAME_DISTRIBUTION_DRIVER =
  "calibration data is not labelled by regime: the same residual distribution is used for STOCKED and ETO until regime-labelled data exists";

const BASIS_DRIVER: Readonly<Record<QuoteBasis, string>> = {
  ARO: "quote basis ARO: lead time counts from order receipt",
  after_approved_submittal: "quote basis after_approved_submittal: submittal review/approval time is NOT included in this forecast",
  ex_works: "quote basis ex_works: transit time to site is NOT included in this forecast",
  unstated: "quote basis unstated: whether submittal approval or transit is included is unknown, adding unquantified uncertainty",
};

const weeks = (days: number): number => Math.round((Math.max(0, days) / 7) * 100) / 100;
const roundP = (p: number): number => Math.round(p * 10_000) / 10_000;

const isLowInformation = (p50: number | null, interval80: Interval | null): boolean =>
  p50 === null || interval80 === null || interval80.hi - interval80.lo > LOW_INFORMATION_WIDTH_RATIO * p50;

export function forecastLeadTime(input: LeadTimeForecastInput): LeadTimeForecast {
  const quote = input.quote ?? null;
  const { regime, drivers: regimeDrivers } = classifyRegime(input.config_flags, quote?.stocked_claim);
  const drivers = [...regimeDrivers];
  const availableDays = input.order_date && input.need_by_date ? daysBetweenDates(input.order_date, input.need_by_date) : null;
  const quotedWeeks = quote ? [quote.weeks_min, quote.weeks_max].filter((w): w is number => w !== null) : [];
  const promiseWeeks = quotedWeeks.length > 0 ? Math.max(...quotedWeeks) : null;
  if (quote && promiseWeeks === null) drivers.push("quote states no lead-time number; treated as no quote");

  const forecast =
    quote && promiseWeeks !== null
      ? quoteConformal(input, quote, promiseWeeks, availableDays, drivers)
      : marketPrior(input, availableDays, drivers);
  return LeadTimeForecastSchema.parse({ regime, ...forecast });
}

type Body = Omit<LeadTimeForecast, "regime">;

function quoteConformal(input: LeadTimeForecastInput, quote: QuoteInput, promiseWeeks: number, availableDays: number | null, drivers: string[]): Body {
  const priorsExcluded = input.priors.map((p) => ({ ref_id: p.ref_id, reason: "not used: a vendor quote is present (market priors apply only without a quote)" }));
  const pooled = sortedResiduals(input.calibration);
  const pooledMedian = median(pooled);
  const n = pooled.length;
  if (quote.weeks_min !== null && quote.weeks_max !== null && quote.weeks_min < quote.weeks_max) {
    drivers.push(`quoted range ${quote.weeks_min}–${quote.weeks_max} wk: the max (${promiseWeeks} wk) is used as the promise (conservative)`);
  }
  drivers.push(BASIS_DRIVER[quote.basis]);

  if (pooledMedian === null) {
    drivers.push("no calibration pairs: the quote cannot be calibrated, abstaining");
    return abstain(input, quote.basis, drivers, priorsExcluded);
  }

  const shift = vendorShift(input.vendor_history, pooledMedian, "pooled median");
  drivers.push(shift.driver, SAME_DISTRIBUTION_DRIVER);
  const residuals = pooled.map((e) => e + shift.shift_days);
  const promisedDays = promiseWeeks * 7;
  const synthetic = input.calibration.some((p) => p.label === "SYNTHETIC");
  if (synthetic) drivers.push(`calibration set (n=${n}) is SYNTHETIC: stated coverage describes the generated process, not real vendors`);

  const interval = (coverage: ConformalCoverage): Interval | null => {
    const bounds = conformalResidualBounds(residuals, coverage);
    if (!bounds) {
      drivers.push(`n=${n} calibration pairs is too few for a finite ${coverage * 100}% conformal bound (needs ≥ ${minPairsForCoverage(coverage)}): interval withheld`);
      return null;
    }
    return { lo: weeks(promisedDays + bounds.lo), hi: weeks(promisedDays + bounds.hi), coverage };
  };
  const [interval80, interval95] = CONFORMAL_COVERAGES.map(interval) as [Interval | null, Interval | null];
  const p50 = weeks(promisedDays + median(residuals)!);

  const coverage = input.heldout && input.heldout.length > 0 ? evaluateCoverage(input.calibration, input.heldout) : null;
  if (coverage) drivers.push(`held-out coverage measured on the pooled (unshifted) model over n=${coverage.n} pairs`);

  let pByDate: Body["p_by_date"] = null;
  const p = availableDays === null ? null : probabilityWithin(residuals, promisedDays, availableDays);
  if (p !== null && input.need_by_date) {
    pByDate = { date: input.need_by_date, p: roundP(p) };
    if (quote.basis !== "ARO") drivers.push("p_by_date assumes the lead-time clock starts at order_date, so it is an upper bound for this basis");
  }

  return {
    p50_weeks: p50,
    interval_80: interval80,
    interval_95: interval95,
    p_by_date: pByDate,
    basis: quote.basis,
    source: "quote_conformal",
    drivers,
    vendor_adjustment: shift.adjustment,
    calibration: {
      n,
      synthetic,
      heldout_coverage_80: coverage?.coverage_80 ?? null,
      heldout_coverage_95: coverage?.coverage_95 ?? null,
      heldout_n: coverage?.n ?? 0,
    },
    priors_used: [],
    priors_excluded: priorsExcluded,
    low_information: isLowInformation(p50, interval80),
  };
}

function marketPrior(input: LeadTimeForecastInput, availableDays: number | null, drivers: string[]): Body {
  const mixture = buildMixturePrior(input.priors);
  if (!mixture.quantile || !mixture.cdf) {
    drivers.push("no quote and no verified, hashed market range: abstaining rather than guessing");
    return abstain(input, "unstated", drivers, mixture.excluded);
  }
  const shift = vendorShift(input.vendor_history, 0, "market-range baseline");
  const shiftWeeks = shift.shift_days / 7;
  const q = (level: number): number => weeks((mixture.quantile!(level) + shiftWeeks) * 7);
  drivers.push(
    `market prior: equal-weight uniform mixture of ${mixture.used.length} verified dated range(s)`,
    "market ranges do not state a counting basis (ARO vs. after submittal vs. ex works)",
    shift.driver,
  );
  if (!mixture.pump_specific) drivers.push("market ranges are not pump-specific");

  const interval80: Interval = { lo: q(0.1), hi: q(0.9), coverage: 0.8 };
  const p50 = q(0.5);
  const pByDate =
    availableDays !== null && input.need_by_date
      ? { date: input.need_by_date, p: roundP(mixture.cdf(availableDays / 7 - shiftWeeks)) }
      : null;
  return {
    p50_weeks: p50,
    interval_80: interval80,
    interval_95: { lo: q(0.025), hi: q(0.975), coverage: 0.95 },
    p_by_date: pByDate,
    basis: "unstated",
    source: "market_prior",
    drivers,
    vendor_adjustment: shift.adjustment,
    calibration: unusedCalibration(input),
    priors_used: mixture.used,
    priors_excluded: mixture.excluded,
    low_information: !mixture.pump_specific || isLowInformation(p50, interval80),
  };
}

function abstain(input: LeadTimeForecastInput, basis: QuoteBasis, drivers: string[], excluded: Body["priors_excluded"]): Body {
  const shift = vendorShift(input.vendor_history, 0, "baseline");
  return {
    p50_weeks: null,
    interval_80: null,
    interval_95: null,
    p_by_date: null,
    basis,
    source: "none",
    drivers,
    vendor_adjustment: { ...shift.adjustment, applied: false },
    calibration: unusedCalibration(input),
    priors_used: [],
    priors_excluded: excluded,
    low_information: true,
  };
}

const unusedCalibration = (input: LeadTimeForecastInput): Body["calibration"] => ({
  n: input.calibration.length,
  synthetic: input.calibration.some((p) => p.label === "SYNTHETIC"),
  heldout_coverage_80: null,
  heldout_coverage_95: null,
  heldout_n: 0,
});
