import { describe, expect, it } from "vitest";
import { buildCommitmentView, VENDOR_SILENCE_STALE_DAYS, type CommitmentLineInput, type CommitmentRevisionInput } from "./vendor-commitments.js";

const DAY = 86_400_000;
const NOW = new Date("2026-12-20T12:00:00Z");

let seq = 0;
const revision = (
  promised: string,
  observed: string,
  overrides: Partial<CommitmentRevisionInput> = {},
): CommitmentRevisionInput => {
  seq += 1;
  return {
    id: `rev-${seq}`, commitmentKind: "FORECAST", promisedArrivalDate: promised, observedAt: new Date(observed),
    recordedAt: new Date(observed), source: "test-source", sourceEventId: null, sourceVersion: null,
    evidenceRef: "test://ref", taintStatus: "verified", ...overrides,
  };
};

const line = (overrides: Partial<CommitmentLineInput> = {}): CommitmentLineInput => ({
  poLineId: "pol-1", poId: "po-1", vendor: { id: "v-1", name: "Vendor" }, packageId: "pkg-1", quantity: 2,
  contractualArrivalDate: "2026-12-28", currentForecastArrivalDate: null,
  revisions: [], receivedAt: [], ...overrides,
});

describe("buildCommitmentView", () => {
  it("measures slip against the contractual date and the latest promise", () => {
    const [view] = buildCommitmentView([line({
      revisions: [revision("2027-01-04", "2026-12-13T09:00:00Z"), revision("2027-01-07", "2026-12-14T09:00:00Z")],
    })], NOW);
    expect(view!.latest_promised_date).toBe("2027-01-07");
    expect(view!.slip_days).toBe(10);
  });

  it("orders revisions by observed time, not arrival order, before judging the latest promise", () => {
    const [view] = buildCommitmentView([line({
      revisions: [revision("2027-01-07", "2026-12-14T09:00:00Z"), revision("2027-01-04", "2026-12-13T09:00:00Z")],
    })], NOW);
    expect(view!.revisions.map((r) => r.promised_arrival_date)).toEqual(["2027-01-04", "2027-01-07"]);
    expect(view!.latest_promised_date).toBe("2027-01-07");
  });

  it("lets a higher source_version win even when it was observed earlier", () => {
    const base = { source: "sandbox-vendor-email", sourceEventId: "pump-forecast-001" };
    const [view] = buildCommitmentView([line({
      revisions: [
        // v2 carries the vendor's later decision but a vendor clock that reads earlier than v1.
        revision("2027-01-07", "2026-12-13T09:00:00Z", { ...base, sourceEventId: "pump-forecast-001-v2", sourceVersion: 2 }),
        revision("2027-01-04", "2026-12-14T09:00:00Z", { ...base, sourceEventId: "pump-forecast-001-v1", sourceVersion: 1 }),
      ],
    })], NOW);
    expect(view!.latest_promised_date).toBe("2027-01-07");
    expect(view!.slip_days).toBe(10);
    expect(view!.revisions.map((r) => r.source_version)).toEqual([1, 2]);
    expect(view!.revisions.map((r) => r.source_event_id)).toEqual(["pump-forecast-001-v1", "pump-forecast-001-v2"]);
  });

  it("computes slip ratio as the share of consecutive revisions that moved the date later", () => {
    const [view] = buildCommitmentView([line({
      revisions: [
        revision("2026-12-28", "2026-12-10T16:00:00Z"),
        revision("2027-01-04", "2026-12-13T09:00:00Z"),
        revision("2027-01-07", "2026-12-14T09:00:00Z"),
        revision("2027-01-06", "2026-12-23T08:00:00Z"),
      ],
    })], NOW);
    expect(view!.slip_ratio).toBeCloseTo(2 / 3);
  });

  it("leaves slip ratio null with fewer than two revisions", () => {
    const [view] = buildCommitmentView([line({ revisions: [revision("2026-12-28", "2026-12-10T16:00:00Z")] })], NOW);
    expect(view!.slip_ratio).toBeNull();
    expect(view!.slip_days).toBe(0);
  });

  it("marks staleness only after more than the threshold of whole silent days", () => {
    const atBoundary = new Date(NOW.getTime() - VENDOR_SILENCE_STALE_DAYS * DAY);
    const pastBoundary = new Date(NOW.getTime() - (VENDOR_SILENCE_STALE_DAYS + 1) * DAY);
    const [exact, past] = buildCommitmentView([
      line({ revisions: [revision("2026-12-28", atBoundary.toISOString())] }),
      line({ poLineId: "pol-2", revisions: [revision("2026-12-28", pastBoundary.toISOString())] }),
    ], NOW);
    expect(VENDOR_SILENCE_STALE_DAYS).toBe(7);
    expect(exact!.silence_days).toBe(7);
    expect(exact!.stale).toBe(false);
    expect(past!.silence_days).toBe(8);
    expect(past!.stale).toBe(true);
  });

  it("passes untrusted taint status through unchanged", () => {
    const [view] = buildCommitmentView([line({ revisions: [revision("2027-01-07", "2026-12-14T09:00:00Z", { taintStatus: "untrusted" })] })], NOW);
    expect(view!.revisions[0]!.taint_status).toBe("untrusted");
  });

  it("reports actual arrival as the earliest receipt, and null when nothing has been received", () => {
    const [received, pending] = buildCommitmentView([
      line({ receivedAt: [new Date("2026-12-29T10:00:00Z"), new Date("2026-12-28T10:00:00Z"), null] }),
      line({ poLineId: "pol-2", receivedAt: [] }),
    ], NOW);
    expect(received!.actual_arrival_date).toBe("2026-12-28");
    expect(pending!.actual_arrival_date).toBeNull();
  });

  it("returns nulls rather than inventing slip or silence for a line with no commitments", () => {
    const [view] = buildCommitmentView([line({ contractualArrivalDate: null })], NOW);
    expect(view).toMatchObject({
      latest_promised_date: null, slip_days: null, last_heard_at: null, silence_days: null, stale: false, slip_ratio: null,
    });
  });
});
