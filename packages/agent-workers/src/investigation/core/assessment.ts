import type { CommitmentRecord, DeliveryOutcome, InvestigationResult } from "../types.js";
import { DAY_MS, daysBetweenDates, instantMs, promisedDateClaimKey, rankCommitments } from "./timeline.js";

export type FreshnessEntry = InvestigationResult["freshness"][number];
export type StaleEntry = InvestigationResult["stale_commitments"][number];
export type Conflict = InvestigationResult["conflicts"][number];
export type VendorReliability = InvestigationResult["vendor_reliability"];

/**
 * freshness = 0.5^(age_days / halfLifeDays) × KIND_WEIGHT[kind] × TAINT_WEIGHT[taint],
 * where age_days = max(0, asOf − observed_at). Scored on each source's latest commitment.
 */
export const FRESHNESS_HALF_LIFE_DAYS = 14;
export const DEFAULT_STALE_AFTER_DAYS = 21;

export const KIND_WEIGHT: Readonly<Record<CommitmentRecord["commitment_kind"], number>> = {
  CONTRACTUAL: 1,
  ACKNOWLEDGMENT: 0.85,
  FORECAST: 0.6,
  ESTIMATE: 0.4,
};

export const TAINT_WEIGHT: Readonly<Record<CommitmentRecord["taint_status"], number>> = {
  verified: 1,
  derived: 0.8,
  untrusted: 0.5,
};

export interface FreshnessOptions {
  halfLifeDays?: number;
  staleAfterDays?: number;
}

const round = (n: number, places: number): number => Math.round(n * 10 ** places) / 10 ** places;

export const ageDays = (observedAt: string, asOf: string): number =>
  Math.max(0, (instantMs(asOf) - instantMs(observedAt)) / DAY_MS);

export const asOfDate = (asOf: string): string => new Date(instantMs(asOf)).toISOString().slice(0, 10);

export function freshnessScore(r: CommitmentRecord, asOf: string, halfLifeDays = FRESHNESS_HALF_LIFE_DAYS): number {
  return 0.5 ** (ageDays(r.observed_at, asOf) / halfLifeDays) * KIND_WEIGHT[r.commitment_kind] * TAINT_WEIGHT[r.taint_status];
}

export function scoreFreshness(
  records: readonly CommitmentRecord[],
  asOf: string,
  { halfLifeDays = FRESHNESS_HALF_LIFE_DAYS }: FreshnessOptions = {},
): FreshnessEntry[] {
  const latestBySource = new Map<string, CommitmentRecord>();
  for (const r of rankCommitments(records)) latestBySource.set(r.source, r);
  return [...latestBySource.values()]
    .map((r) => ({
      source: r.source,
      score: round(freshnessScore(r, asOf, halfLifeDays), 4),
      age_days: round(ageDays(r.observed_at, asOf), 3),
    }))
    .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

/** Stale = superseded, older than staleAfterDays, or promised date already past with no receipt. */
export function staleCommitments(
  records: readonly CommitmentRecord[],
  asOf: string,
  { received, staleAfterDays = DEFAULT_STALE_AFTER_DAYS }: { received: boolean } & FreshnessOptions,
): StaleEntry[] {
  const ranked = rankCommitments(records);
  const current = ranked.at(-1);
  const today = asOfDate(asOf);
  return ranked.flatMap((r) => {
    const reasons: string[] = [];
    if (current && r.id !== current.id) reasons.push(`superseded by ${current.id}`);
    const age = ageDays(r.observed_at, asOf);
    if (age > staleAfterDays) reasons.push(`age ${round(age, 1)}d exceeds ${staleAfterDays}d threshold`);
    if (!received && r.promised_arrival_date < today) {
      reasons.push(`promised_arrival_date ${r.promised_arrival_date} is past as of ${today} with no receipt`);
    }
    return reasons.length === 0 ? [] : [{ commitment_id: r.id, reason: reasons.join("; ") }];
  });
}

export const slipDays = (d: DeliveryOutcome): number => daysBetweenDates(d.promised_arrival_date, d.actual_arrival_date);

export function vendorReliability(deliveries: readonly DeliveryOutcome[]): VendorReliability {
  const n = deliveries.length;
  if (n === 0) return { promise_vs_actual_slip_ratio: null, mean_slip_days: null, n };
  const slips = deliveries.map(slipDays);
  return {
    promise_vs_actual_slip_ratio: round(slips.filter((s) => s > 0).length / n, 4),
    mean_slip_days: round(slips.reduce((sum, s) => sum + s, 0) / n, 2),
    n,
  };
}

/**
 * Each source's commitment is valid from its observed_at until that same source's next commitment.
 * Two sources whose intervals overlap while promising different dates conflict. Out-of-order records are excluded.
 */
export function detectCommitmentConflicts(records: readonly CommitmentRecord[], excludeIds: ReadonlySet<string> = new Set()): Conflict[] {
  const ranked = rankCommitments(records.filter((r) => !excludeIds.has(r.id)));
  const intervals = ranked.map((r) => {
    const next = ranked.find((s) => s.source === r.source && ranked.indexOf(s) > ranked.indexOf(r));
    return { r, start: instantMs(r.observed_at), end: next ? instantMs(next.observed_at) : Infinity };
  });
  const conflicts: Conflict[] = [];
  intervals.forEach((a, i) => {
    for (const b of intervals.slice(i + 1)) {
      const overlaps = a.start < b.end && b.start < a.end;
      if (a.r.source !== b.r.source && overlaps && a.r.promised_arrival_date !== b.r.promised_arrival_date) {
        conflicts.push({
          claim_key: promisedDateClaimKey(a.r.po_line_id),
          values: [a.r.promised_arrival_date, b.r.promised_arrival_date],
          refs: [a.r.id, b.r.id],
        });
      }
    }
  });
  return conflicts;
}
