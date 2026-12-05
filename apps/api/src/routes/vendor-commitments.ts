// GET /api/vendor-commitments — promised vs revised vs actual arrival per PO line (checklist 4I).
// With DATABASE_URL: recorded vendor commitments and receipts (RECORDED). Without: the view built from ONE named
// replay path of the sandbox fixtures in data/fixtures/demo-events (SANDBOX_FIXTURE, `?path=` selects it).
// Missing dates are null; nothing is inferred.
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { getDb, poLines, purchaseOrders, receipts, vendorCommitments, vendors } from "@pactline/db";
import { rankCommitments, type CommitmentRecord } from "@pactline/agent-workers";
import { demoManifest } from "@pactline/incident-runtime/demo-replay";

export const vendorCommitmentsRoute = new Hono();

/** A PO line with no vendor word for longer than this many whole days is marked stale. */
export const VENDOR_SILENCE_STALE_DAYS = 7;

/** The replay path that shows a vendor delay end to end when the caller names none. */
export const DEFAULT_REPLAY_PATH = "recovery";

const DAY_MS = 86_400_000;

export interface CommitmentRevisionInput {
  id: string;
  commitmentKind: string;
  promisedArrivalDate: string;
  observedAt: Date;
  /** When Pactline learned the commitment; the tie-breaker after valid time (see rankCommitments). */
  recordedAt: Date;
  source: string;
  sourceEventId: string | null;
  sourceVersion: number | null;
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
  revisions: Array<{
    commitment_kind: string;
    promised_arrival_date: string;
    observed_at: string;
    source: string;
    source_event_id: string | null;
    source_version: number | null;
    evidence_ref: string | null;
    taint_status: string;
  }>;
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
  /** The sandbox replay path the lines were built from; null for recorded data. */
  replay_path: string | null;
  generated_at: string;
  stale_after_days: number;
  lines: CommitmentLineView[];
}

const dayNumber = (isoDate: string): number => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

/**
 * Pure: derives slip, staleness and revision metrics for each PO line. `now` is injected so tests are deterministic.
 * Revisions are ordered and the current promise chosen by the investigation's rankCommitments (source version within a
 * vendor series, then valid time, then record time), so an older promise cannot win on a later observation alone.
 */
export function buildCommitmentView(lines: CommitmentLineInput[], now: Date): CommitmentLineView[] {
  return lines.map((line) => {
    const byId = new Map(line.revisions.map((r) => [r.id, r]));
    const ranked = rankCommitments(line.revisions.map(toRecord)).map((record) => byId.get(record.id)!);
    const latest = ranked.at(-1) ?? null;
    const lastHeard = ranked.reduce<Date | null>((max, r) => (max === null || r.observedAt > max ? r.observedAt : max), null);
    const silenceDays = lastHeard ? Math.max(0, Math.floor((now.getTime() - lastHeard.getTime()) / DAY_MS)) : null;

    let laterMoves = 0;
    for (let i = 1; i < ranked.length; i++) {
      if (dayNumber(ranked[i]!.promisedArrivalDate) > dayNumber(ranked[i - 1]!.promisedArrivalDate)) laterMoves++;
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
      revisions: ranked.map((r) => ({
        commitment_kind: r.commitmentKind,
        promised_arrival_date: r.promisedArrivalDate,
        observed_at: r.observedAt.toISOString(),
        source: r.source,
        source_event_id: r.sourceEventId,
        source_version: r.sourceVersion,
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
      slip_ratio: ranked.length < 2 ? null : laterMoves / (ranked.length - 1),
    };
  });
}

/** The investigation's record shape, so ordering is the same rule everywhere. Unknown fields are not sent. */
function toRecord(r: CommitmentRevisionInput): CommitmentRecord {
  return {
    id: r.id,
    po_line_id: "",
    commitment_kind: r.commitmentKind as CommitmentRecord["commitment_kind"],
    promised_arrival_date: r.promisedArrivalDate,
    observed_at: r.observedAt.toISOString(),
    recorded_at: r.recordedAt.toISOString(),
    source: r.source,
    source_event_id: r.sourceEventId,
    source_version: r.sourceVersion,
    evidence_ref: r.evidenceRef,
    taint_status: r.taintStatus as CommitmentRecord["taint_status"],
  };
}

const FIXTURE_DIR = fileURLToPath(
  existsSync(new URL("../data/fixtures/demo-events/", import.meta.url))
    ? new URL("../data/fixtures/", import.meta.url)
    : new URL("../../../../data/fixtures/", import.meta.url),
);

interface FixtureEvent {
  type: string;
  subject_id: string;
  occurred_at: string;
  received_at: string;
  source: string;
  source_event_id: string;
  evidence_ref: string;
  payload: Record<string, unknown>;
}

/**
 * Sandbox view for ONE replay path: its seed (if any) names the PO line; otherwise the lines its events reference.
 * Its events, in manifest order, supply the revisions and receipts. The acknowledgment and contractual date come from
 * the procurement baseline, which every path shares.
 */
async function sandboxLines(replayPath: string): Promise<CommitmentLineInput[]> {
  const manifest = demoManifest(`${FIXTURE_DIR}demo-events/`);
  const scenario = manifest[replayPath]!;
  const eventDir = `${FIXTURE_DIR}demo-events/`;

  const packages = JSON.parse(await readFile(`${FIXTURE_DIR}equipment-packages.json`, "utf8")) as {
    po_lines: Array<{ id: string; po_id: string; supplier_id: string; supplier_name: string; quantity: number; contractual_arrival_date: string }>;
    material_needs: Array<{ id: string; package_id: string }>;
    fulfillment_allocations: Array<{ po_line_id: string; material_need_id: string }>;
    vendor_commitments: Array<{ id: string; po_line_id: string; promised_arrival_date: string; observed_at: string; source: string; evidence_ref: string }>;
  };
  const seed = scenario.seed
    ? (JSON.parse(await readFile(`${eventDir}${scenario.seed}`, "utf8")) as { po_line_id: string })
    : null;
  const events: FixtureEvent[] = [];
  for (const file of scenario.events) events.push(JSON.parse(await readFile(eventDir + file, "utf8")) as FixtureEvent);

  const referencedLines = new Set<string>(seed ? [seed.po_line_id] : []);
  for (const e of events) {
    if (e.subject_id.startsWith("pol-")) referencedLines.add(e.subject_id);
    for (const key of ["po_line_id", "for_po_line_id"]) {
      const value = e.payload[key];
      if (typeof value === "string") referencedLines.add(value);
    }
  }

  const packageOf = (lineId: string) => {
    const materialNeedId = packages.fulfillment_allocations.find((a) => a.po_line_id === lineId)?.material_need_id;
    return packages.material_needs.find((n) => n.id === materialNeedId)?.package_id ?? null;
  };

  return packages.po_lines.flatMap((line) => {
    const packageId = packageOf(line.id);
    if (!packageId || !referencedLines.has(line.id)) return [];
    const acknowledgments: CommitmentRevisionInput[] = packages.vendor_commitments.filter((c) => c.po_line_id === line.id).map((c) => ({
      id: c.id, commitmentKind: "ACKNOWLEDGMENT", promisedArrivalDate: c.promised_arrival_date, observedAt: new Date(c.observed_at),
      recordedAt: new Date(c.observed_at), source: c.source, sourceEventId: c.id, sourceVersion: null, evidenceRef: c.evidence_ref,
      taintStatus: "verified",
    }));
    // Vendor email is external text: its revised dates stay untrusted, as the event fixtures declare.
    const forecasts: CommitmentRevisionInput[] = events.filter((e) => e.type === "VendorCommitmentChanged" && e.subject_id === line.id).map((e) => ({
      id: e.source_event_id, commitmentKind: "FORECAST", promisedArrivalDate: String(e.payload.revised_arrival_date),
      observedAt: new Date(e.occurred_at), recordedAt: new Date(e.received_at), source: e.source,
      sourceEventId: e.source_event_id, sourceVersion: versionOf(e.source_event_id), evidenceRef: e.evidence_ref,
      taintStatus: e.source.includes("vendor-email") ? "untrusted" : "verified",
    }));
    const receivedAt = events.filter((e) => e.type === "ShipmentReceived" && e.subject_id === line.id).map((e) => new Date(e.occurred_at));
    return [{
      poLineId: line.id, poId: line.po_id, vendor: { id: line.supplier_id, name: line.supplier_name }, packageId,
      quantity: line.quantity, contractualArrivalDate: line.contractual_arrival_date, currentForecastArrivalDate: null,
      revisions: [...acknowledgments, ...forecasts], receivedAt,
    }];
  });
}

/** `pump-forecast-001-v2` → 2: the vendor's own version of the message, which ranks it within its series. */
const versionOf = (sourceEventId: string): number | null => {
  const match = /-v(\d+)$/i.exec(sourceEventId);
  return match ? Number(match[1]) : null;
};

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
      id: c.id, commitmentKind: c.commitmentKind, promisedArrivalDate: c.promisedArrivalDate, observedAt: c.observedAt,
      recordedAt: c.createdAt, source: c.source, sourceEventId: c.sourceEventId, sourceVersion: c.sourceVersion,
      evidenceRef: c.evidenceRef, taintStatus: c.taintStatus,
    })),
    receivedAt: receiptRows.filter((r) => r.poLineId === line.id).map((r) => r.receivedAt),
  }));
}

vendorCommitmentsRoute.get("/", async (c) => {
  const now = new Date();
  const replayPath = c.req.query("path") ?? DEFAULT_REPLAY_PATH;
  if (!Object.hasOwn(demoManifest(`${FIXTURE_DIR}demo-events/`), replayPath)) {
    return c.json({ error: "Unknown replay path" }, 400);
  }

  const source = process.env.DATABASE_URL ? "RECORDED" : "SANDBOX_FIXTURE";
  const inputs = source === "RECORDED" ? await recordedLines() : await sandboxLines(replayPath);
  const view: VendorCommitmentsView = {
    source,
    replay_path: source === "SANDBOX_FIXTURE" ? replayPath : null,
    generated_at: now.toISOString(),
    stale_after_days: VENDOR_SILENCE_STALE_DAYS,
    lines: buildCommitmentView(inputs, now),
  };
  return c.json(view);
});
