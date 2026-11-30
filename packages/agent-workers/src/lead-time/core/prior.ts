import type { MarketReportPrior } from "../types.js";

export interface MixturePrior {
  used: string[];
  excluded: { ref_id: string; reason: string }[];
  pump_specific: boolean;
  /** Exact inverse CDF of the equal-weight uniform mixture, in weeks. Null when no entry is usable. */
  quantile: ((q: number) => number) | null;
  cdf: ((weeks: number) => number) | null;
}

function exclusionReason(p: MarketReportPrior): string | null {
  if (!p.verified) return "not verified against the source";
  if (p.content_hash === null) return "no content hash";
  if (p.range_weeks === null) return "no lead-time range";
  if (p.range_weeks.lo > p.range_weeks.hi) return "range lo exceeds hi";
  return null;
}

/**
 * Equal-weight mixture of U(lo, hi) over each usable range (lo = hi is a point mass). The CDF is piecewise linear
 * between sorted breakpoints, so the quantile is inverted exactly: q falls either inside a linear segment
 * (interpolate) or on a jump at a point mass (return that breakpoint).
 */
export function buildMixturePrior(priors: readonly MarketReportPrior[]): MixturePrior {
  const ordered = [...priors].sort((a, b) => (a.ref_id < b.ref_id ? -1 : a.ref_id > b.ref_id ? 1 : 0));
  const excluded: MixturePrior["excluded"] = [];
  const ranges: { ref_id: string; lo: number; hi: number; pump: boolean }[] = [];
  for (const p of ordered) {
    const reason = exclusionReason(p);
    if (reason !== null || p.range_weeks === null) excluded.push({ ref_id: p.ref_id, reason: reason ?? "no lead-time range" });
    else ranges.push({ ref_id: p.ref_id, lo: p.range_weeks.lo, hi: p.range_weeks.hi, pump: p.pump_specific });
  }
  const base = { used: ranges.map((r) => r.ref_id), excluded, pump_specific: ranges.some((r) => r.pump) };
  if (ranges.length === 0) return { ...base, quantile: null, cdf: null };

  const k = ranges.length;
  const component = (x: number, inclusive: boolean) => (r: { lo: number; hi: number }): number => {
    if (r.lo === r.hi) return (inclusive ? x >= r.lo : x > r.lo) ? 1 : 0;
    return Math.min(1, Math.max(0, (x - r.lo) / (r.hi - r.lo)));
  };
  const cdf = (x: number): number => ranges.map(component(x, true)).reduce((s, v) => s + v, 0) / k;
  const cdfLeft = (x: number): number => ranges.map(component(x, false)).reduce((s, v) => s + v, 0) / k;
  const breaks = [...new Set(ranges.flatMap((r) => [r.lo, r.hi]))].sort((a, b) => a - b);

  const quantile = (q: number): number => {
    let prev = breaks[0]!;
    if (cdf(prev) >= q) return prev;
    for (const b of breaks.slice(1)) {
      const fPrev = cdf(prev);
      const fLeft = cdfLeft(b);
      if (fLeft >= q) return prev + ((q - fPrev) / (fLeft - fPrev)) * (b - prev);
      if (cdf(b) >= q) return b;
      prev = b;
    }
    return breaks[breaks.length - 1]!;
  };
  return { ...base, quantile, cdf };
}
