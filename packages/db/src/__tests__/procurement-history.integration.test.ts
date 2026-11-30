import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  asId,
  type PackageId,
  type POLineId,
  type ProjectId,
  type PurchaseOrderId,
  type ReceiptId,
  type VendorId,
} from "@pactline/domain";
import { createDb, migrate, WorldStore } from "../index.js";

const TEST_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_URL ? describe : describe.skip;

/** Own schema, so this file never truncates tables another integration file is using. */
const SCHEMA = "pl_test_procurement_history";

const sameTarget = (a: string, b: string) => {
  const t = (u: string) => {
    const { host, port, database } = new pg.Client({ connectionString: u });
    return JSON.stringify([host.toLowerCase().replace(/-pooler(?=\.)/, ""), port, database]);
  };
  return t(a) === t(b);
};

const vendor = asId<VendorId>("v-hist");
const otherVendor = asId<VendorId>("v-other");
const project = asId<ProjectId>("proj-hist");
const pkg = asId<PackageId>("pkg-hist");
const po = asId<PurchaseOrderId>("po-hist");
const otherPo = asId<PurchaseOrderId>("po-other");
const pol = (s: string) => asId<POLineId>(`pol-${s}`);
const rcpt = (s: string) => asId<ReceiptId>(`rcpt-${s}`);

describeIfDb("ProcurementRepo read paths used by the S2 investigation adapter", () => {
  let pool: pg.Pool;
  let world: WorldStore;

  beforeAll(async () => {
    for (const appUrl of [process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED]) {
      if (appUrl && sameTarget(appUrl, TEST_URL!)) throw new Error("TEST_DATABASE_URL must target a dedicated test database");
    }
    pool = new pg.Pool({ connectionString: TEST_URL!, options: `-c search_path=${SCHEMA},public`, max: 4 });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await migrate(pool, SCHEMA);
    world = new WorldStore(createDb(pool).db);
    const p = world.procurement;

    await world.schedule.upsertProject({ id: project, name: "Delivery history test" });
    await p.upsertVendor({ id: vendor, name: "History Vendor" });
    await p.upsertVendor({ id: otherVendor, name: "Other Vendor" });
    await p.upsertEquipmentPackage({ id: pkg, projectId: project, type: "CENTRIFUGAL_PUMP", description: "Pump", requiredQuantity: 1, status: "ACTIVE" });
    await p.upsertPurchaseOrder({ id: po, projectId: project, vendorId: vendor, status: "RELEASED", releasedOn: "2026-06-01" });
    await p.upsertPurchaseOrder({ id: otherPo, projectId: project, vendorId: otherVendor, status: "RELEASED", releasedOn: "2026-06-02" });

    const line = (id: string, poId: PurchaseOrderId, contractualArrivalDate: string, status = "CLOSED", quantity = 1) =>
      p.upsertPoLine({ id: pol(id), poId, packageId: pkg, quantity, contractualArrivalDate, status });
    const receive = (id: string, line: string, receivedAt: string | null, evidenceRef: string | null, qty = 1) =>
      p.recordReceipt({ id: rcpt(id), poLineId: pol(line), shippedQty: qty, receivedQty: qty, receivedAt: receivedAt ? new Date(receivedAt) : null, evidenceRef });

    await line("a-late", po, "2026-08-01");
    await receive("a", "a-late", "2026-08-15T14:00:00Z", "ev-a");

    await line("b-early", po, "2026-09-01");
    await receive("b", "b-early", "2026-08-25T09:30:00Z", "ev-b");

    // Later receipt inserted first: the earliest received_at must win regardless of insertion order.
    await line("c-two", po, "2026-10-01");
    await receive("c-second", "c-two", "2026-10-20T10:00:00Z", "ev-c-second");
    await receive("c-first", "c-two", "2026-10-05T08:00:00Z", "ev-c-first");

    await line("d-undated", po, "2026-11-01");
    await receive("d", "d-undated", null, "ev-d");

    await line("e-open", po, "2026-12-01", "OPEN");

    await line("f-other", otherPo, "2026-07-01");
    await receive("f", "f-other", "2026-07-10T00:00:00Z", "ev-f");

    // Two receipts stamped at the same instant: evidence ref is tie-broken by receipt id, not physical row order.
    await line("g-tie", po, "2026-11-15");
    await receive("g-z", "g-tie", "2026-11-20T12:00:00Z", "ev-g-z");
    await receive("g-a", "g-tie", "2026-11-20T12:00:00Z", "ev-g-a");

    // 1 of 10 pumps early, the other 9 late: the delivery completes on the late receipt, not the early one.
    await line("h-partial", po, "2026-08-01", "CLOSED", 10);
    await receive("h-early", "h-partial", "2026-07-20T08:00:00Z", "ev-h-early", 1);
    await receive("h-rest", "h-partial", "2026-09-10T08:00:00Z", "ev-h-rest", 9);

    // Only 4 of 10 received so far: still open, excluded.
    await line("i-short", po, "2026-08-01", "OPEN", 10);
    await receive("i", "i-short", "2026-07-25T08:00:00Z", "ev-i", 4);

    // A dated zero-quantity receipt delivers nothing: excluded.
    await line("j-zero", po, "2026-08-01", "OPEN");
    await receive("j", "j-zero", "2026-07-26T08:00:00Z", "ev-j", 0);
  }, 120_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await pool?.end();
  });

  it("listVendorDeliveryHistory returns only this vendor's fully received lines, dated by the receipt that completed them", async () => {
    const rows = await world.procurement.listVendorDeliveryHistory(vendor);

    for (const r of rows) {
      expect(r.completedAt).toBeInstanceOf(Date);
      expect(Number.isNaN(r.completedAt.getTime())).toBe(false);
      expect(r.poCreatedAt).toBeInstanceOf(Date);
    }
    expect(rows.map(({ poCreatedAt: _ignored, ...r }) => r)).toEqual([
      { poLineId: "pol-a-late", vendorId: vendor, releasedOn: "2026-06-01", contractualArrivalDate: "2026-08-01", completedAt: new Date("2026-08-15T14:00:00Z"), evidenceRef: "ev-a" },
      { poLineId: "pol-b-early", vendorId: vendor, releasedOn: "2026-06-01", contractualArrivalDate: "2026-09-01", completedAt: new Date("2026-08-25T09:30:00Z"), evidenceRef: "ev-b" },
      { poLineId: "pol-c-two", vendorId: vendor, releasedOn: "2026-06-01", contractualArrivalDate: "2026-10-01", completedAt: new Date("2026-10-05T08:00:00Z"), evidenceRef: "ev-c-first" },
      { poLineId: "pol-g-tie", vendorId: vendor, releasedOn: "2026-06-01", contractualArrivalDate: "2026-11-15", completedAt: new Date("2026-11-20T12:00:00Z"), evidenceRef: "ev-g-a" },
      { poLineId: "pol-h-partial", vendorId: vendor, releasedOn: "2026-06-01", contractualArrivalDate: "2026-08-01", completedAt: new Date("2026-09-10T08:00:00Z"), evidenceRef: "ev-h-rest" },
    ]);
  });

  it("listVendorDeliveryHistory is empty for a vendor with no purchase orders", async () => {
    expect(await world.procurement.listVendorDeliveryHistory(asId<VendorId>("v-none"))).toEqual([]);
  });

  it("listVendorCommitments round-trips Dates and source_version, newest observation first", async () => {
    const p = world.procurement;
    await p.recordVendorCommitment({
      poLineId: pol("e-open"),
      commitmentKind: "CONTRACTUAL",
      promisedArrivalDate: "2026-12-01",
      observedAt: new Date("2026-06-01T00:00:00Z"),
      source: "po",
      taintStatus: "verified",
    });
    await p.recordVendorCommitment({
      poLineId: pol("e-open"),
      commitmentKind: "ACKNOWLEDGMENT",
      promisedArrivalDate: "2026-12-10",
      observedAt: new Date("2026-07-04T15:30:00Z"),
      source: "vendor_email",
      sourceEventId: "evt-ack-1",
      sourceVersion: 7,
      evidenceRef: "ev-ack",
      taintStatus: "untrusted",
    });

    const rows = await p.listVendorCommitments(pol("e-open"));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.observedAt).toBeInstanceOf(Date);
      expect(r.createdAt).toBeInstanceOf(Date);
      expect(Number.isNaN(r.createdAt.getTime())).toBe(false);
    }
    expect(rows[0]).toMatchObject({
      commitmentKind: "ACKNOWLEDGMENT",
      promisedArrivalDate: "2026-12-10",
      observedAt: new Date("2026-07-04T15:30:00Z"),
      source: "vendor_email",
      sourceEventId: "evt-ack-1",
      sourceVersion: 7,
      evidenceRef: "ev-ack",
      taintStatus: "untrusted",
    });
    expect(rows[1]).toMatchObject({
      commitmentKind: "CONTRACTUAL",
      observedAt: new Date("2026-06-01T00:00:00Z"),
      sourceEventId: null,
      sourceVersion: null,
      evidenceRef: null,
    });
    expect(await p.listVendorCommitments(pol("a-late"))).toEqual([]);
  });
});
