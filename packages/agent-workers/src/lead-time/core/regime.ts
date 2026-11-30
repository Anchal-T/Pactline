import type { Regime } from "../types.js";

export interface ConfigFlags {
  stocked?: boolean;
  engineered_to_order?: boolean;
  special_materials?: boolean;
  seismic?: boolean;
}

/**
 * ETO is the conservative default. engineered_to_order, special_materials or seismic force ETO.
 * STOCKED needs a positive stocking signal (config `stocked` or the quote's `stocked_claim`) and no contrary one.
 * Any disagreement between signals resolves to ETO with a driver naming the conflict.
 */
export function classifyRegime(flags: ConfigFlags, stockedClaim: boolean | null | undefined): { regime: Regime; drivers: string[] } {
  const etoReasons = (["engineered_to_order", "special_materials", "seismic"] as const).filter((k) => flags[k] === true);
  const stockSignals = [flags.stocked, stockedClaim].filter((s): s is boolean => typeof s === "boolean");
  const claimsStock = stockSignals.includes(true);

  if (etoReasons.length > 0) {
    const drivers = [`regime ETO: ${etoReasons.join(", ")}`];
    if (claimsStock) drivers.push(`conflicting flags: stocked signal present alongside ${etoReasons.join(", ")}; ETO (conservative) used`);
    return { regime: "ETO", drivers };
  }
  if (claimsStock && stockSignals.includes(false)) {
    return { regime: "ETO", drivers: ["conflicting stocking signals between config and quote; ETO (conservative) used"] };
  }
  if (claimsStock) return { regime: "STOCKED", drivers: ["regime STOCKED: stocked signal with no ETO, special-material or seismic flag"] };
  return { regime: "ETO", drivers: ["regime ETO: no positive stocking evidence (conservative default)"] };
}
