import type { CalibrationPair } from "../types.js";

/**
 * Split-conformal on residuals e = actual − promised (days), sorted ascending e(1) ≤ … ≤ e(n).
 * Coverage 1−α uses tail t = α/2, written as 1/TAIL_DENOMINATOR so the indices are exact integers:
 *   k_lo = ⌊(n+1)·t⌋,  k_hi = ⌈(n+1)(1−t)⌉ = (n+1) − k_lo,  interval = [e(k_lo), e(k_hi)].
 * When k_lo < 1 (equivalently k_hi > n) the order statistic does not exist, the interval is unbounded,
 * and we abstain (null) rather than invent a bound. Finite only for n ≥ TAIL_DENOMINATOR − 1 (80%: 9, 95%: 39).
 */
export const CONFORMAL_COVERAGES = [0.8, 0.95] as const;
export type ConformalCoverage = (typeof CONFORMAL_COVERAGES)[number];
export const TAIL_DENOMINATOR: Readonly<Record<ConformalCoverage, number>> = { 0.8: 10, 0.95: 40 };

export const minPairsForCoverage = (coverage: ConformalCoverage): number => TAIL_DENOMINATOR[coverage] - 1;

export const residualDays = (pair: CalibrationPair): number => pair.actual_lead_days - pair.promised_lead_days;

export const sortedResiduals = (pairs: readonly CalibrationPair[]): number[] => pairs.map(residualDays).sort((a, b) => a - b);

/** Median of an ascending-sorted list (mean of the two middle values for even n). */
export function median(sorted: readonly number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const lo = sorted[Math.floor((n - 1) / 2)]!;
  const hi = sorted[Math.floor(n / 2)]!;
  return (lo + hi) / 2;
}

/** Residual bounds [e(k_lo), e(k_hi)] in days, or null when the conformal order statistic does not exist. */
export function conformalResidualBounds(sorted: readonly number[], coverage: ConformalCoverage): { lo: number; hi: number } | null {
  const n = sorted.length;
  const kLo = Math.floor((n + 1) / TAIL_DENOMINATOR[coverage]);
  if (kLo < 1) return null;
  const kHi = n + 1 - kLo;
  return { lo: sorted[kLo - 1]!, hi: sorted[kHi - 1]! };
}

/**
 * P(promised + e ≤ availableDays) as #{e_i ≤ availableDays − promised} / (n+1). The +1 in the denominator is the
 * conformal correction for the unseen test residual: the estimate never reaches 1 and is the conservative end of
 * the exchangeable range [k/(n+1), (k+1)/(n+1)].
 */
export function probabilityWithin(sorted: readonly number[], promisedDays: number, availableDays: number): number | null {
  if (sorted.length === 0) return null;
  const threshold = availableDays - promisedDays;
  return sorted.filter((e) => e <= threshold).length / (sorted.length + 1);
}

export interface CoverageReport {
  coverage_80: number | null;
  coverage_95: number | null;
  n: number;
}

/** Fits residual bounds on `calibration` only and scores the fraction of `heldout` actuals inside each interval. */
export function evaluateCoverage(calibration: readonly CalibrationPair[], heldout: readonly CalibrationPair[]): CoverageReport {
  const sorted = sortedResiduals(calibration);
  const score = (coverage: ConformalCoverage): number | null => {
    const bounds = conformalResidualBounds(sorted, coverage);
    if (!bounds || heldout.length === 0) return null;
    const inside = heldout.filter((p) => {
      const e = residualDays(p);
      return e >= bounds.lo && e <= bounds.hi;
    }).length;
    return inside / heldout.length;
  };
  return { coverage_80: score(0.8), coverage_95: score(0.95), n: heldout.length };
}
