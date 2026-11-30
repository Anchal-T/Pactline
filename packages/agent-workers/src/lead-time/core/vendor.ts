import { slipDays, vendorReliability } from "../../investigation/core/assessment.js";
import type { DeliveryOutcome } from "../../investigation/types.js";
import type { LeadTimeForecast } from "../types.js";
import { median } from "./conformal.js";

/** Fewer closed deliveries than this and the vendor's median slip is too noisy to move the forecast. */
export const MIN_VENDOR_HISTORY = 5;

export interface VendorShift {
  /** Days added to the whole forecast distribution. 0 when not applied. Shifting moves the interval; it never narrows it. */
  shift_days: number;
  adjustment: LeadTimeForecast["vendor_adjustment"];
  driver: string;
}

/**
 * Shift = median(vendor slips) − reference median, applied only when n_vendor ≥ MIN_VENDOR_HISTORY.
 * The reference is the pooled calibration residual median, or 0 for a market prior (which carries no promise error).
 */
export function vendorShift(history: readonly DeliveryOutcome[], referenceMedian: number, referenceLabel: string): VendorShift {
  const reliability = vendorReliability(history);
  const base = { slip_ratio: reliability.promise_vs_actual_slip_ratio, mean_slip_days: reliability.mean_slip_days, n: reliability.n };
  if (history.length < MIN_VENDOR_HISTORY) {
    return {
      shift_days: 0,
      adjustment: { ...base, applied: false },
      driver: `vendor history too thin to adjust (n=${history.length}, need ≥ ${MIN_VENDOR_HISTORY} closed deliveries); no vendor shift applied`,
    };
  }
  const vendorMedian = median(history.map(slipDays).sort((a, b) => a - b))!;
  const shift = vendorMedian - referenceMedian;
  return {
    shift_days: shift,
    adjustment: { ...base, applied: true },
    driver: `vendor promise-vs-actual history (n=${history.length}) median slip ${vendorMedian} d vs ${referenceLabel} ${referenceMedian} d: distribution shifted by ${shift >= 0 ? "+" : ""}${shift} d (width unchanged)`,
  };
}
