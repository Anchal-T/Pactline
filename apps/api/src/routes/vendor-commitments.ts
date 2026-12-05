// GET /api/vendor-commitments — promised vs revised vs actual arrival per PO line (checklist 4I).
// With DATABASE_URL: recorded vendor commitments and receipts (RECORDED). Without: the same view built from the
// sandbox fixtures in data/fixtures (SANDBOX_FIXTURE). Missing dates are null; nothing is inferred.
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { getDb, poLines, purchaseOrders, receipts, vendorCommitments, vendors } from "@pactline/db";

export const vendorCommitmentsRoute = new Hono();

/** A PO line with no vendor word for longer than this many whole days is marked stale. */
export const VENDOR_SILENCE_STALE_DAYS = 7;

const DAY_MS = 86_400_000;

export interface CommitmentRevisionInput {
  commitmentKind: string;
  promisedArrivalDate: string;
  observedAt: Date;
  source: string;
  evidenceRef: string | null;
  taintStatus: string;
}

export interface CommitmentLineInput {
  poLineId: string;
  poId: string;
  vendor: { id: string; name: string };
  packageId: string;
  quantity: number;
  contractualArrivalDate: string | null;
  currentForecastArrivalDate: string | null;
  revisions: CommitmentRevisionInput[];
  receivedAt: Array<Date | null>;
}

export interface CommitmentLineView {
  po_line_id: string;
  po_id: string;
  vendor: { id: string; name: string };
  package_id: string;
  quantity: number;
  contractual_arrival_date: string | null;
  current_forecast_arrival_date: string | null;
  revisions: Array<{ commitment_kind: string; promised_arrival_date: string; observed_at: string; source: string; evidence_ref: string | null; taint_status: string }>;
  latest_promised_date: string | null;
  /** Latest promise minus the contractual date, in days. Null when either date is unknown. */
  slip_days: number | null;
  /** Earliest receipt date (UTC), or null when nothing has been received. */
  actual_arrival_date: string | null;
  last_heard_at: string | null;
  /** Whole days since the last vendor word, measured at the injected `now`. */
  silence_days: number | null;
  stale: boolean;
  /** Share of consecutive revisions that moved the promised date later. Null with fewer than two revisions. */
  slip_ratio: number | null;
}

export interface VendorCommitmentsView {
  source: "RECORDED" | "SANDBOX_FIXTURE";
  generated_at: string;
  stale_after_days: number;
  lines: CommitmentLineView[];
}

const dayNumber = (isoDate: string): number => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

/** Pure: derives slip, staleness and revision metrics for each PO line. `now` is injected so tests are deterministic. */
export function buildCommitmentView(lines: CommitmentLineInput[], now: Date): CommitmentLineView[] {
  return lines.map((line) => {
    const revisions = [...line.revisions].sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
    const latest = revisions.at(-1) ?? null;
    const lastHeard = latest?.observedAt ?? null;
    const silenceDays = lastHeard ? Math.max(0, Math.floor((now.getTime() - lastHeard.getTime()) / DAY_MS)) : null;

    let laterMoves = 0;
    for (let i = 1; i < revisions.length; i++) {
      if (dayNumber(revisions[i]!.promisedArrivalDate) > dayNumber(revisions[i - 1]!.promisedArrivalDate)) laterMoves++;
    }
    const received = line.receivedAt.filter((d): d is Date => d !== null).sort((a, b) => a.getTime() - b.getTime());

    return {
      po_line_id: line.poLineId,
      po_id: line.poId,
      vendor: line.vendor,
      package_id: line.packageId,
      quantity: line.quantity,
      contractual_arrival_date: line.contractualArrivalDate,
      current_forecast_arrival_date: line.currentForecastArrivalDate,
      revisions: revisions.map((r) => ({
        commitment_kind: r.commitmentKind,
        promised_arrival_date: r.promisedArrivalDate,
        observed_at: r.observedAt.toISOString(),
        source: r.source,
        evidence_ref: r.evidenceRef,
        taint_status: r.taintStatus,
      })),
      latest_promised_date: latest?.promisedArrivalDate ?? null,
      slip_days: latest && line.contractualArrivalDate
        ? dayNumber(latest.promisedArrivalDate) - dayNumber(line.contractualArrivalDate)
        : null,
      actual_arrival_date: received[0] ? isoDay(received[0]) : null,
      last_heard_at: lastHeard?.toISOString() ?? null,
      silence_days: silenceDays,
      stale: silenceDays !== null && silenceDays > VENDOR_SILENCE_STALE_DAYS,
      slip_ratio: revisions.length < 2 ? null : laterMoves / (revisions.length - 1),
    };
  });
}

const FIXTURE_DIR = fileURLToPath(new URL("../../../../data/fixtures/", import.meta.url));

interface FixtureEvent {
  type: string;
  subject_id: string;
  occurred_at: string;
  source: string;
  evidence_ref: string;
  payload: Record<string, unknown>;
}

/** Sandbox view: PO lines and acknowledgments from equipment-packages.json, revisions and receipts from the demo events. */
async function sandboxLines(): Promise<CommitmentLineInput[]> {
  const packages = JSON.parse(await readFile(`${FIXTURE_DIR}equipment-packages.json`, "utf8")) as {
    po_lines: Array<{ id: string; po_id: string; supplier_id: string; supplier_name: string; quantity: number; contractual_arrival_date: string }>;
    material_needs: Array<{ id: string; package_id: string }>;
    fulfillment_allocations: Array<{ po_line_id: string; material_need_id: string }>;
    vendor_commitments: Array<{ id: string; po_line_id: string; promised_arrival_date: string; observed_at: string; source: string; evidence_ref: string }>;
  };
  const eventDir = `${FIXTURE_DIR}demo-events/`;
  const eventFiles = (await readdir(eventDir)).filter((f) => /^\d\d[a-z]?-.*\.json$/.test(f));
  const events: FixtureEvent[] = await Promise.all(eventFiles.map(async (f) => JSON.parse(await readFile(eventDir + f, "utf8")) as FixtureEvent));

  const packageOf = (lineId: string) => {
    const materialNeedId = packages.fulfillment_allocations.find((a) => a.po_line_id === lineId)?.material_need_id;
    return packages.material_needs.find((n) => n.id === materialNeedId)?.package_id ?? null;
  };

  return packages.po_lines.flatMap((line) => {
    const packageId = packageOf(line.id);
    if (!packageId) return [];
    const acknowledgments: CommitmentRevisionInput[] = packages.vendor_commitments.filter((c) => c.po_line_id === line.id).map((c) => ({
      commitmentKind: "ACKNOWLEDGMENT", promisedArrivalDate: c.promised_arrival_date, observedAt: new Date(c.observed_at),
      source: c.source, evidenceRef: c.evidence_ref, taintStatus: "verified",
    }));
    // Vendor email is external text: its revised dates stay untrusted, as the event fixtures declare.
    const forecasts: CommitmentRevisionInput[] = events.filter((e) => e.type === "VendorCommitmentChanged" && e.subject_id === line.id).map((e) => ({
      commitmentKind: "FORECAST", promisedArrivalDate: String(e.payload.revised_arrival_date), observedAt: new Date(e.occurred_at),
      source: e.source, evidenceRef: e.evidence_ref, taintStatus: e.source.includes("vendor-email") ? "untrusted" : "verified",
    }));
    const receivedAt = events.filter((e) => e.type === "ShipmentReceived" && e.subject_id === line.id).map((e) => new Date(e.occurred_at));
    return [{
      poLineId: line.id, poId: line.po_id, vendor: { id: line.supplier_id, name: line.supplier_name }, packageId,
      quantity: line.quantity, contractualArrivalDate: line.contractual_arrival_date, currentForecastArrivalDate: null,
      revisions: [...acknowledgments, ...forecasts], receivedAt,
    }];
  });
}

async function recordedLines(): Promise<CommitmentLineInput[]> {
  const db = getDb();
  const lines = await db.select({
    id: poLines.id, poId: poLines.poId, packageId: poLines.packageId, quantity: poLines.quantity,
    contractualArrivalDate: poLines.contractualArrivalDate, currentForecastArrivalDate: poLines.currentForecastArrivalDate,
    vendorId: vendors.id, vendorName: vendors.name,
  }).from(poLines)
    .innerJoin(purchaseOrders, eq(poLines.poId, purchaseOrders.id))
    .innerJoin(vendors, eq(purchaseOrders.vendorId, vendors.id))
    .orderBy(poLines.id);
  const commitments = await db.select().from(vendorCommitments).orderBy(vendorCommitments.observedAt);
  const receiptRows = await db.select({ poLineId: receipts.poLineId, receivedAt: receipts.receivedAt }).from(receipts);

  return lines.map((line) => ({
    poLineId: line.id, poId: line.poId, vendor: { id: line.vendorId, name: line.vendorName }, packageId: line.packageId,
    quantity: Number(line.quantity), contractualArrivalDate: line.contractualArrivalDate,
    currentForecastArrivalDate: line.currentForecastArrivalDate,
    revisions: commitments.filter((c) => c.poLineId === line.id).map((c) => ({
      commitmentKind: c.commitmentKind, promisedArrivalDate: c.promisedArrivalDate, observedAt: c.observedAt,
      source: c.source, evidenceRef: c.evidenceRef, taintStatus: c.taintStatus,
    })),
    receivedAt: receiptRows.filter((r) => r.poLineId === line.id).map((r) => r.receivedAt),
  }));
}

vendorCommitmentsRoute.get("/", async (c) => {
  const now = new Date();
  const source = process.env.DATABASE_URL ? "RECORDED" : "SANDBOX_FIXTURE";
  const inputs = source === "RECORDED" ? await recordedLines() : await sandboxLines();
  const view: VendorCommitmentsView = {
    source,
    generated_at: now.toISOString(),
    stale_after_days: VENDOR_SILENCE_STALE_DAYS,
    lines: buildCommitmentView(inputs, now),
  };
  return c.json(view);
});
