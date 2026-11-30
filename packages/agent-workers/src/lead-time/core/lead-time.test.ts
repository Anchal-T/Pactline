import { describe, expect, it } from "vitest";
import type { DeliveryOutcome } from "../../investigation/types.js";
import { LeadTimeForecastSchema, type CalibrationPair, type MarketReportPrior } from "../types.js";
import { loadLeadTimeEvalData, parseCalibrationCsv } from "./calibration.js";
import { conformalResidualBounds, evaluateCoverage, probabilityWithin, sortedResiduals } from "./conformal.js";
import { forecastLeadTime, type LeadTimeForecastInput } from "./forecast.js";
import { buildMixturePrior } from "./prior.js";
import { classifyRegime } from "./regime.js";
import { MIN_VENDOR_HISTORY } from "./vendor.js";

const { calibration, heldout } = loadLeadTimeEvalData();

const HEADER = "record_id,label,observed_date,promised_lead_days,actual_lead_days,error_days_actual_minus_promise";

const delivery = (i: number, slip: number): DeliveryOutcome => {
  const promised = new Date(Date.UTC(2025, 0, 1 + i * 10));
  const actual = new Date(promised.getTime() + slip * 86_400_000);
  return {
    po_line_id: `POL-${i}`,
    vendor_id: "V-1",
    ordered_at: "2024-12-01",
    promised_arrival_date: promised.toISOString().slice(0, 10),
    actual_arrival_date: actual.toISOString().slice(0, 10),
    evidence_ref: `ev-${i}`,
  };
};

const prior = (over: Partial<MarketReportPrior>): MarketReportPrior => ({
  ref_id: "MR-1",
  publisher: "Example Publisher",
  title: "Equipment lead times",
  uri: "https://example.com/report",
  published: "2026-06",
  retrieved_at: "2026-11-01T00:00:00Z",
  content_hash: `sha256:${"a".repeat(64)}`,
  locator: { page: 3 },
  excerpt: "lead times 10-20 weeks",
  category: "hvac_equipment",
  pump_specific: false,
  range_weeks: { lo: 10, hi: 20 },
  verified: true,
  ...over,
});

const base = (over: Partial<LeadTimeForecastInput> = {}): LeadTimeForecastInput => ({
  quote: { weeks_min: 6, weeks_max: 6, basis: "ARO" },
  config_flags: {},
  vendor_history: [],
  calibration,
  heldout,
  priors: [],
  ...over,
});

const width = (i: { lo: number; hi: number } | null): number => (i ? i.hi - i.lo : Infinity);

describe("calibration CSV", () => {
  it("loads the repo calibration and held-out files", () => {
    expect(calibration).toHaveLength(80);
    expect(heldout).toHaveLength(40);
    expect(calibration.every((p) => p.label === "SYNTHETIC")).toBe(true);
    const ids = new Set(calibration.map((p) => p.record_id));
    expect(heldout.some((p) => ids.has(p.record_id))).toBe(false);
  });

  it("rejects malformed rows with the line number", () => {
    expect(() => parseCalibrationCsv(`${HEADER}\nCAL-1,SYNTHETIC,2024-01-01,abc,10,0`)).toThrow(/line 2: promised_lead_days/);
    expect(() => parseCalibrationCsv(`${HEADER}\nCAL-1,GUESSED,2024-01-01,10,10,0`)).toThrow(/line 2: label/);
    expect(() => parseCalibrationCsv(`${HEADER}\nCAL-1,SYNTHETIC,2024-01-01,10,12,0`)).toThrow(/line 2: error_days/);
    expect(() => parseCalibrationCsv(`${HEADER}\nCAL-1,SYNTHETIC,2024-01-01,10`)).toThrow(/line 2: expected 6 cells/);
    expect(() => parseCalibrationCsv(`${HEADER}\nCAL-1,SYNTHETIC,2024-01-01,10,10,0\nCAL-1,SYNTHETIC,2024-01-08,10,10,0`)).toThrow(/duplicate/);
    expect(() => parseCalibrationCsv("record_id,label\nx,y")).toThrow(/header invalid/);
  });
});

describe("split-conformal", () => {
  it("uses k_lo = ⌊(n+1)/D⌋, k_hi = n+1−k_lo and abstains below the minimum n", () => {
    const sorted = Array.from({ length: 19 }, (_, i) => i + 1);
    expect(conformalResidualBounds(sorted, 0.8)).toEqual({ lo: 2, hi: 18 });
    expect(conformalResidualBounds(sorted.slice(0, 8), 0.8)).toBeNull();
    expect(conformalResidualBounds(sorted.slice(0, 9), 0.8)).toEqual({ lo: 1, hi: 9 });
    expect(conformalResidualBounds(sorted, 0.95)).toBeNull();
  });

  it("measures held-out coverage fitted on calibration only", () => {
    const report = evaluateCoverage(calibration, heldout);
    console.log(`held-out coverage: 80% = ${report.coverage_80}, 95% = ${report.coverage_95}, n = ${report.n}`);
    expect(report.n).toBe(40);
    for (const c of [report.coverage_80, report.coverage_95]) {
      expect(c).not.toBeNull();
      expect(c!).toBeGreaterThanOrEqual(0);
      expect(c!).toBeLessThanOrEqual(1);
    }
    expect(report.coverage_80!).toBeGreaterThanOrEqual(0.7);
  });

  it("never narrows with fewer calibration pairs (nested prefixes by observed_date: 8, 20, 80)", () => {
    const byDate = [...calibration].sort((a, b) => a.observed_date.localeCompare(b.observed_date));
    for (const coverage of [0.8, 0.95] as const) {
      const widths = [8, 20, 80].map((n) => width(conformalResidualBounds(sortedResiduals(byDate.slice(0, n)), coverage)));
      expect(widths[0]!).toBeGreaterThanOrEqual(widths[1]!);
      expect(widths[1]!).toBeGreaterThanOrEqual(widths[2]!);
    }
  });

  it("p_by_date applies the +1 correction and never reaches 1", () => {
    const sorted = sortedResiduals(calibration);
    expect(probabilityWithin(sorted, 42, 10_000)).toBe(80 / 81);
    expect(probabilityWithin(sorted, 42, 0)).toBe(0);
  });
});

describe("forecastLeadTime", () => {
  it("6-week ARO quote, no vendor history: conformal p50 and intervals with measured coverage", () => {
    const f = forecastLeadTime(base({ order_date: "2026-12-01", need_by_date: "2027-01-26" }));
    console.log("6-week ARO forecast:", JSON.stringify({ p50: f.p50_weeks, i80: f.interval_80, i95: f.interval_95, p_by_date: f.p_by_date }));
    expect(LeadTimeForecastSchema.safeParse(f).success).toBe(true);
    expect(f.source).toBe("quote_conformal");
    expect(f.interval_80!.lo).toBeLessThanOrEqual(f.p50_weeks!);
    expect(f.interval_80!.hi).toBeGreaterThanOrEqual(f.p50_weeks!);
    expect(width(f.interval_95)).toBeGreaterThanOrEqual(width(f.interval_80));
    expect(f.calibration).toMatchObject({ n: 80, synthetic: true, heldout_n: 40 });
    expect(f.calibration.heldout_coverage_80).toBe(evaluateCoverage(calibration, heldout).coverage_80);
    expect(f.vendor_adjustment.applied).toBe(false);
    expect(f.drivers.some((d) => d.includes("too thin"))).toBe(true);
    expect(f.p_by_date!.p).toBeGreaterThan(0);
    expect(f.p_by_date!.p).toBeLessThan(1);
  });

  it("uses the max of a quoted range and states the basis caveats", () => {
    const f = forecastLeadTime(base({ quote: { weeks_min: 4, weeks_max: 6, basis: "after_approved_submittal" } }));
    const six = forecastLeadTime(base());
    expect(f.p50_weeks).toBe(six.p50_weeks);
    expect(f.drivers.some((d) => d.includes("max (6 wk)"))).toBe(true);
    expect(f.drivers.some((d) => d.includes("submittal review/approval time is NOT included"))).toBe(true);
    const ex = forecastLeadTime(base({ quote: { weeks_min: null, weeks_max: 6, basis: "ex_works" } }));
    expect(ex.drivers.some((d) => d.includes("transit time to site is NOT included"))).toBe(true);
    const unstated = forecastLeadTime(base({ quote: { weeks_min: 6, weeks_max: 6, basis: "unstated" } }));
    expect(unstated.drivers.some((d) => d.includes("unquantified uncertainty"))).toBe(true);
  });

  it("applies the vendor shift only at or above the minimum history, never narrowing", () => {
    const pooled = forecastLeadTime(base());
    const thin = forecastLeadTime(base({ vendor_history: Array.from({ length: MIN_VENDOR_HISTORY - 1 }, (_, i) => delivery(i, 21)) }));
    expect(thin.vendor_adjustment).toMatchObject({ applied: false, n: MIN_VENDOR_HISTORY - 1, slip_ratio: 1 });
    expect(thin.p50_weeks).toBe(pooled.p50_weeks);

    const late = forecastLeadTime(base({ vendor_history: Array.from({ length: MIN_VENDOR_HISTORY }, (_, i) => delivery(i, 14)) }));
    expect(late.vendor_adjustment).toMatchObject({ applied: true, n: MIN_VENDOR_HISTORY, mean_slip_days: 14 });
    expect(late.p50_weeks).toBe(pooled.p50_weeks! + 2);
    expect(width(late.interval_80)).toBeCloseTo(width(pooled.interval_80), 6);
    expect(width(late.interval_95)).toBeCloseTo(width(pooled.interval_95), 6);
    expect(late.drivers.some((d) => d.includes("shifted by +14 d"))).toBe(true);
  });

  it("is deterministic and independent of calibration row order", () => {
    const a = forecastLeadTime(base({ order_date: "2026-12-01", need_by_date: "2027-01-26" }));
    const b = forecastLeadTime(base({ order_date: "2026-12-01", need_by_date: "2027-01-26", calibration: [...calibration].reverse() }));
    expect(b).toEqual(a);
    expect(forecastLeadTime(base())).toEqual(forecastLeadTime(base()));
  });

  it("flags low information when the 80% width exceeds 3 × p50", () => {
    const wide: CalibrationPair[] = Array.from({ length: 20 }, (_, i) => ({
      record_id: `W-${i}`,
      label: "SYNTHETIC",
      observed_date: "2025-01-01",
      promised_lead_days: 7,
      actual_lead_days: i < 15 ? 7 : 7 + 200 * (i - 14),
    }));
    const f = forecastLeadTime(base({ quote: { weeks_min: 1, weeks_max: 1, basis: "ARO" }, calibration: wide, heldout: [] }));
    expect(width(f.interval_80)).toBeGreaterThan(3 * f.p50_weeks!);
    expect(f.low_information).toBe(true);
    expect(forecastLeadTime(base()).low_information).toBe(false);
  });

  it("withholds intervals that need more calibration pairs than exist", () => {
    const f = forecastLeadTime(base({ calibration: calibration.slice(0, 20) }));
    expect(f.interval_80).not.toBeNull();
    expect(f.interval_95).toBeNull();
    expect(f.drivers.some((d) => d.includes("too few for a finite 95%"))).toBe(true);
  });

  it("abstains with no quote and no usable prior", () => {
    const f = forecastLeadTime(base({ quote: null, priors: [prior({ verified: false })] }));
    expect(f).toMatchObject({ source: "none", p50_weeks: null, interval_80: null, interval_95: null, low_information: true });
    expect(f.priors_excluded).toEqual([{ ref_id: "MR-1", reason: "not verified against the source" }]);
  });
});

describe("market-report mixture prior", () => {
  it("uses only verified, hashed, ranged entries and excludes the rest with reasons", () => {
    const mix = buildMixturePrior([
      prior({ ref_id: "MR-OK" }),
      prior({ ref_id: "MR-UNVERIFIED", verified: false }),
      prior({ ref_id: "MR-NOHASH", content_hash: null }),
      prior({ ref_id: "MR-NORANGE", range_weeks: null }),
    ]);
    expect(mix.used).toEqual(["MR-OK"]);
    expect(mix.excluded.map((e) => e.ref_id).sort()).toEqual(["MR-NOHASH", "MR-NORANGE", "MR-UNVERIFIED"]);
  });

  it("inverts the equal-weight uniform mixture exactly", () => {
    const mix = buildMixturePrior([prior({ ref_id: "A", range_weeks: { lo: 10, hi: 20 } }), prior({ ref_id: "B", range_weeks: { lo: 20, hi: 30 } })]);
    expect(mix.quantile!(0.5)).toBeCloseTo(20, 10);
    expect(mix.quantile!(0.1)).toBeCloseTo(12, 10);
    expect(mix.quantile!(0.975)).toBeCloseTo(29.5, 10);
    expect(mix.cdf!(15)).toBeCloseTo(0.25, 10);
    const point = buildMixturePrior([prior({ ref_id: "A", range_weeks: { lo: 8, hi: 8 } }), prior({ ref_id: "B", range_weeks: { lo: 10, hi: 20 } })]);
    expect(point.quantile!(0.3)).toBe(8);
    expect(point.quantile!(0.75)).toBeCloseTo(15, 10);
  });

  it("forecasts from the prior only without a quote and marks non-pump ranges low information", () => {
    const f = forecastLeadTime(base({ quote: null, priors: [prior({}), prior({ ref_id: "MR-X", verified: false })] }));
    expect(LeadTimeForecastSchema.safeParse(f).success).toBe(true);
    expect(f).toMatchObject({ source: "market_prior", p50_weeks: 15, priors_used: ["MR-1"], low_information: true });
    expect(f.interval_80).toEqual({ lo: 11, hi: 19, coverage: 0.8 });
    expect(f.drivers).toContain("market ranges are not pump-specific");
    expect(f.calibration.heldout_coverage_80).toBeNull();

    const quoted = forecastLeadTime(base({ priors: [prior({})] }));
    expect(quoted.priors_used).toEqual([]);
    expect(quoted.priors_excluded[0]!.reason).toMatch(/quote is present/);

    const pump = forecastLeadTime(base({ quote: null, priors: [prior({ pump_specific: true })] }));
    expect(pump.drivers).not.toContain("market ranges are not pump-specific");
    expect(pump.low_information).toBe(false);
  });
});

describe("regime", () => {
  it("defaults to ETO, honours stocked, forces ETO on special materials / seismic, and resolves conflicts to ETO", () => {
    expect(classifyRegime({}, null).regime).toBe("ETO");
    expect(classifyRegime({ stocked: true }, null).regime).toBe("STOCKED");
    expect(classifyRegime({}, true).regime).toBe("STOCKED");
    expect(classifyRegime({ stocked: true, special_materials: true }, null).regime).toBe("ETO");
    expect(classifyRegime({ stocked: true, seismic: true }, null).regime).toBe("ETO");
    const conflict = classifyRegime({ stocked: true, engineered_to_order: true }, null);
    expect(conflict.regime).toBe("ETO");
    expect(conflict.drivers.some((d) => d.startsWith("conflicting flags"))).toBe(true);
    const quoteConflict = classifyRegime({ stocked: false }, true);
    expect(quoteConflict.regime).toBe("ETO");
    expect(quoteConflict.drivers[0]).toMatch(/conflicting stocking signals/);
  });

  it("states that both regimes share one residual distribution", () => {
    const f = forecastLeadTime(base({ config_flags: { stocked: true } }));
    expect(f.regime).toBe("STOCKED");
    expect(f.drivers.some((d) => d.includes("same residual distribution is used for STOCKED and ETO"))).toBe(true);
  });
});
