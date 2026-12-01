import type { CommitmentRecord, Fact, InvestigationResult } from "../types.js";

export type BeliefChange = InvestigationResult["belief_changes"][number];
export type OutOfOrderEntry = InvestigationResult["out_of_order"][number];

export const DAY_MS = 86_400_000;

export const instantMs = (iso: string): number => Date.parse(iso);

export const daysBetweenDates = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export const promisedDateClaimKey = (poLineId: string): string => `po_line.${poLineId}.promised_arrival_date`;

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Records of one vendor message thread: same source and source_event_id without its trailing `-vN`. */
export const seriesKey = (r: CommitmentRecord): string =>
  r.source_event_id === null ? `${r.source}#id:${r.id}` : `${r.source}#${r.source_event_id.replace(/-v\d+$/i, "")}`;

const compareWithinSeries = (a: CommitmentRecord, b: CommitmentRecord): number =>
  (a.source_version ?? -1) - (b.source_version ?? -1) ||
  instantMs(a.observed_at) - instantMs(b.observed_at) ||
  instantMs(a.recorded_at) - instantMs(b.recorded_at) ||
  compareStrings(a.id, b.id);

/**
 * Valid-time precedence, oldest first; the last element is the current commitment.
 * Within a series the effective time is forced strictly increasing in source_version, so a
 * higher version always outranks a lower one even if the vendor's own timestamps disagree.
 * Across series: effective time, then recorded_at, then id. Independent of input order.
 */
export function rankCommitments(records: readonly CommitmentRecord[]): CommitmentRecord[] {
  const series = new Map<string, CommitmentRecord[]>();
  for (const r of records) {
    const key = seriesKey(r);
    series.set(key, [...(series.get(key) ?? []), r]);
  }
  const effective = new Map<string, number>();
  for (const members of series.values()) {
    let previous = -Infinity;
    for (const r of [...members].sort(compareWithinSeries)) {
      previous = Math.max(instantMs(r.observed_at), previous + 1);
      effective.set(r.id, previous);
    }
  }
  const at = (r: CommitmentRecord): number => effective.get(r.id) ?? instantMs(r.observed_at);
  return [...records].sort(
    (a, b) => at(a) - at(b) || instantMs(a.recorded_at) - instantMs(b.recorded_at) || compareStrings(a.id, b.id),
  );
}

const recordedBy = (records: readonly CommitmentRecord[], tMs: number): CommitmentRecord[] =>
  records.filter((r) => instantMs(r.recorded_at) <= tMs);

/** What we believed at instant `t`: only records already recorded by then, current in valid time. */
export function beliefAsOf(records: readonly CommitmentRecord[], t: string): CommitmentRecord | null {
  return rankCommitments(recordedBy(records, instantMs(t))).at(-1) ?? null;
}

/** Every change of the believed commitment over record time: what moved, by how much, when we learned it, from whom. */
export function beliefChanges(records: readonly CommitmentRecord[]): BeliefChange[] {
  const instants = [...new Set(records.map((r) => instantMs(r.recorded_at)))].sort((a, b) => a - b);
  const changes: BeliefChange[] = [];
  let previous: CommitmentRecord | null = null;
  for (const tMs of instants) {
    const current = rankCommitments(recordedBy(records, tMs)).at(-1);
    if (!current || current.id === previous?.id) continue;
    changes.push({
      from_date: previous?.promised_arrival_date ?? null,
      to_date: current.promised_arrival_date,
      slip_days: previous ? daysBetweenDates(previous.promised_arrival_date, current.promised_arrival_date) : null,
      learned_at: current.recorded_at,
      commitment_id: current.id,
    });
    previous = current;
  }
  return changes;
}

/** A record is out of order when, at the moment it was recorded, the believed commitment already outranked it. */
export function detectOutOfOrder(records: readonly CommitmentRecord[]): OutOfOrderEntry[] {
  const ranked = rankCommitments(records);
  const position = new Map(ranked.map((r, i) => [r.id, i]));
  const entries: OutOfOrderEntry[] = [];
  for (const r of ranked) {
    const own = position.get(r.id) ?? -1;
    const earlier = records.filter((s) => instantMs(s.recorded_at) < instantMs(r.recorded_at));
    const believed = Math.max(-1, ...earlier.map((s) => position.get(s.id) ?? -1));
    const superseding = ranked[believed];
    if (believed > own && superseding) entries.push({ commitment_id: r.id, superseded_by: superseding.id });
  }
  return entries;
}

/** Bi-temporal facts: valid_from = observed_at, valid_to = observed_at of the next commitment in valid time. */
export function buildTimeline(records: readonly CommitmentRecord[]): Fact[] {
  const ranked = rankCommitments(records);
  return ranked.map((r, i) => {
    const next = ranked[i + 1];
    const validTo = next ? (instantMs(next.observed_at) >= instantMs(r.observed_at) ? next.observed_at : r.observed_at) : null;
    return {
      fact_id: `fact.${r.id}`,
      claim_key: promisedDateClaimKey(r.po_line_id),
      value: r.promised_arrival_date,
      valid_from: r.observed_at,
      valid_to: validTo,
      recorded_at: r.recorded_at,
      source: r.source,
      refs: r.evidence_ref === null ? [r.id] : [r.id, r.evidence_ref],
      trust: r.taint_status,
    };
  });
}
