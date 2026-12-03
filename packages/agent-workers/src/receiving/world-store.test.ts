import { readFileSync } from "node:fs";
import type { DB } from "@pactline/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { NAMEPLATE_SCHEMA } from "./reader.js";
import { verifyReceipt } from "./specialist.js";
import {
  approvedConfigRevision,
  createWorldStoreReceivingLoader,
  postgresConfigApprovalReader,
  type ConfigApprovalReader,
  type PoLineApproval,
} from "./world-store.js";

const at = new Date("2026-12-01T00:00:00Z");
const line = { id: "pol-pump-001", productConfigId: "cfg-bg-e1510-125bc-950-1750", quantity: "2.000", version: 4, updatedAt: at };
const config = {
  id: "cfg-bg-e1510-125bc-950-1750", manufacturer: "Bell & Gossett (Xylem)", model: "1.25BC", revision: 2, createdAt: at,
  specs: { impeller_diameter_in: 9.5, curve_speed_rpm: 1750, market_frequency_hz: 60, motor: { voltageV: 208, phases: 3, ratedPowerKw: 3.73 } },
};
type Repos = Parameters<typeof createWorldStoreReceivingLoader>;
type ApprovalRow = PoLineApproval;
/** An Engineer of Record technical acceptance granted on this PO line. */
const grant = (configRev: string, overrides: Partial<ApprovalRow> = {}): ApprovalRow => ({
  subjectId: "pol-pump-001", incidentPoLineId: null, scope: "technical_acceptance",
  configRev, outcome: "GRANTED", grantedRole: "ENGINEER_OF_RECORD", invalidatedAt: null, ...overrides,
});
/** By default an approval on the PO line pins the configuration's current revision. */
const loader = (poLine: unknown, cfg: unknown, rows?: ApprovalRow[]) => {
  const asked: string[] = [];
  const load = createWorldStoreReceivingLoader(
    () => ({ getPoLine: async () => poLine }) as unknown as ReturnType<Repos[0]>,
    () => ({ getProductConfiguration: async () => cfg }) as unknown as ReturnType<Repos[1]>,
    (): ConfigApprovalReader => ({
      listPoLineApprovals: async (poLineId) => {
        asked.push(poLineId);
        return rows ?? (cfg ? [grant(`${(cfg as typeof config).id}@${(cfg as typeof config).revision}`)] : []);
      },
    }),
  );
  return Object.assign(load, { asked });
};

describe("world-store receiving loader", () => {
  it("derives expected nameplate values from the PO line and its configuration, citing both records", async () => {
    const snap = await loader(line, config)("pol-pump-001");
    expect(snap?.po_line).toEqual({ id: "pol-pump-001", quantity: 2, revision: 4 });
    expect(snap?.approved_config).toEqual({ id: config.id, revision: 2, approved_revision: 2 });
    expect(snap?.expected.impeller_diameter?.value).toBeCloseTo(241.3);
    expect(snap?.expected).toMatchObject({ voltage: { value: 208, required: true }, frequency: { value: 60, required: true }, speed: { value: 1750, required: false } });
    expect(snap?.expected.efficiency_class).toBeUndefined();
    expect(snap?.sources.map((ref) => ref.kind)).toEqual(["po", "submittal"]);
    expect(snap?.expected.config_reference?.source_ref).toBe(snap?.sources[0]?.ref_id);
  });

  it("expects the printed model for a row seeded the way packages/db seed stores it (family + model)", async () => {
    const reference = JSON.parse(readFileSync(new URL("../../../../data/specs/pump-reference.json", import.meta.url), "utf8"));
    const c = reference.product_configurations[0];
    // Same shape as packages/db/src/seed.ts: model column is "<family> <model>", specs is the whole reference object.
    const seeded = { id: c.id, manufacturer: c.manufacturer, family: c.family, model: `${c.family} ${c.model}`, revision: 1, createdAt: at, specs: c };
    const snap = await loader(line, seeded)("pol-pump-001");
    expect(seeded.model).toBe("e-1510 1.25BC");
    expect(snap?.expected.model).toMatchObject({ value: "1.25BC", also: ["e-1510 1.25BC"] });

    const withoutSpecsModel = await loader(line, { ...seeded, specs: { ...c, model: undefined } })("pol-pump-001");
    expect(withoutSpecsModel?.expected.model?.value).toBe("1.25BC");

    const plate = "Manufacturer: Bell & Gossett\nModel: 1.25BC\nSerial: SBX-1\nVoltage: 208 V\nPhase: 3 ph\nFrequency: 60 Hz";
    const read = (value: string | number, excerpt: string, unit?: string) => ({ value, ...(unit ? { unit } : {}), excerpt });
    const output = {
      legible: true, config_reference: null, impeller_diameter: null, speed: null, motor_power: null, efficiency_class: null,
      rated_flow: null, rated_head: null, manufacturer: read("Bell & Gossett", "Manufacturer: Bell & Gossett"),
      model: read("1.25BC", "Model: 1.25BC"), serial: read("SBX-1", "Serial: SBX-1"),
      voltage: read(208, "Voltage: 208 V", "V"), phases: read(3, "Phase: 3 ph", "ph"), frequency: read(60, "Frequency: 60 Hz", "Hz"),
    };
    const result = await verifyReceipt({
      po_line_id: "pol-pump-001",
      units: [{ unit_id: "u1", photos: [{ evidence_ref: "p1", uri: "sandbox://p1.png", content_hash: `sha256:${"c".repeat(64)}`, captured_at: "2026-12-28T10:00:00Z", transcript: plate }] }],
    }, {
      load: async () => snap && { ...snap, expected: { ...snap.expected, voltage: { value: 208, source_ref: snap.sources[1]!.ref_id, required: true }, phases: { value: 3, source_ref: snap.sources[1]!.ref_id, required: true } } },
      reader: { schema: NAMEPLATE_SCHEMA, invoke: async () => ({ output, usage: { model: "sandbox-vision", tokens_in: 1, tokens_out: 1, usd: 0, ms: 1 } }) },
    });
    expect(result.result.units[0]!.matches.find((m) => m.field === "model")).toMatchObject({ verdict: "MATCH", expected: "1.25BC" });
    expect(result.result.units[0]!.identity_established).toBe(true);
  });

  it("takes the approved revision only from granted, uninvalidated Engineer of Record approvals of this configuration", () => {
    const id = config.id;
    const po = "pol-pump-001";
    expect(approvedConfigRevision(po, id, [grant(`${id}@1`), grant(`${id}@3`)])).toBe(3);
    expect(approvedConfigRevision(po, id, [])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { invalidatedAt: at })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { outcome: "REJECTED" })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { grantedRole: "PROCUREMENT_MANAGER" })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}-alt@2`), grant(null as unknown as string), grant(`${id}@x`)])).toBeNull();
  });

  it("reads bare revision pins only on approvals whose subject is the configuration", () => {
    const id = config.id;
    const po = "pol-pump-001";
    // A bare pin on a PO-line approval is not bound to a configuration: after the PO line switches to another
    // configuration at the same revision number, it would approve that one too.
    expect(approvedConfigRevision(po, id, [grant("2")])).toBeNull();
    expect(approvedConfigRevision(po, "cfg-other", [grant("2")])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`)])).toBe(2);
    expect(approvedConfigRevision(po, "cfg-other", [grant(`${id}@2`)])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(" 2 ", { subjectId: id, incidentPoLineId: po })])).toBe(2);
    // A bare pin on another subject (e.g. a recovery plan) does not say which configuration it is.
    expect(approvedConfigRevision(po, id, [grant("2", { subjectId: "plan-demo-pump-recovery", incidentPoLineId: po })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { subjectId: "plan-demo-pump-recovery", incidentPoLineId: po })])).toBe(2);
  });

  it("ignores approvals for another PO line and approvals in a scope that does not accept a configuration", () => {
    const id = config.id;
    const po = "pol-pump-001";
    // The same shared catalog configuration approved for a different PO line or project.
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { subjectId: "pol-other-009" })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { subjectId: id, incidentPoLineId: "pol-other-009" })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { subjectId: id, incidentPoLineId: null })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { scope: "expedite_po" })])).toBeNull();
    expect(approvedConfigRevision(po, id, [grant(`${id}@2`, { scope: "substitute_product" })])).toBe(2);
  });

  it("queries approvals by the PO line as subject or through the incident they were granted in", () => {
    // Builds the SQL only; the pool never connects.
    const db = drizzle("postgres://sandbox:sandbox@127.0.0.1:1/none") as unknown as DB;
    const query = postgresConfigApprovalReader(db).listPoLineApprovals("pol-pump-001") as unknown as { toSQL(): { sql: string; params: unknown[] } };
    const { sql, params } = query.toSQL();
    expect(sql).toMatch(/from "approvals" left join "incidents" on "approvals"\."incident_id" = "incidents"\."id"/);
    expect(sql).toMatch(/where \("approvals"\."subject_id" = \$1 or "incidents"\."po_line_id" = \$2\)/);
    expect(params).toEqual(["pol-pump-001", "pol-pump-001"]);
  });

  it("asks the approval store for this PO line's approvals and abstains on another PO's grant", async () => {
    const load = loader(line, config, [grant(`${config.id}@2`, { subjectId: "pol-other-009" })]);
    const snap = await load("pol-pump-001");
    expect(load.asked).toEqual(["pol-pump-001"]);
    expect(snap?.approved_config.approved_revision).toBeNull();
  });

  it("does not verify against a configuration revision the engineer never approved, even without a caller pin", async () => {
    const output = {
      legible: true, manufacturer: null, model: null, impeller_diameter: null, speed: null, efficiency_class: null,
      rated_flow: null, rated_head: null, motor_power: { value: 5, unit: "hp", excerpt: "Motor: 5 hp" }, config_reference: { value: config.id, excerpt: `Configuration reference: ${config.id}` },
      serial: { value: "SBX-1", excerpt: "Serial: SBX-1" }, voltage: { value: 208, unit: "V", excerpt: "Voltage: 208 V" },
      phases: { value: 3, unit: "ph", excerpt: "Phase: 3 ph" }, frequency: { value: 60, unit: "Hz", excerpt: "Frequency: 60 Hz" },
    };
    const transcript = `Configuration reference: ${config.id}\nMotor: 5 hp\nSerial: SBX-1\nVoltage: 208 V\nPhase: 3 ph\nFrequency: 60 Hz`;
    const run = (rows: ApprovalRow[]) => verifyReceipt({
      po_line_id: "pol-pump-001",
      units: [{ unit_id: "u1", photos: [{ evidence_ref: "p1", uri: "sandbox://p1.png", content_hash: `sha256:${"c".repeat(64)}`, captured_at: "2026-12-28T10:00:00Z", transcript }] }],
    }, {
      load: loader({ ...line, quantity: "1" }, config, rows),
      reader: { schema: NAMEPLATE_SCHEMA, invoke: async () => ({ output, usage: { model: "sandbox-vision", tokens_in: 1, tokens_out: 1, usd: 0, ms: 1 } }) },
    });
    // Approval pins revision 1; the configuration has since moved to revision 2 (the approval row was not invalidated).
    const drifted = await run([grant(`${config.id}@1`)]);
    expect(drifted).toMatchObject({ status: "ABSTAINED", handoff: { reason_code: "CONFLICTING_SOURCES" }, result: { disposition_recommendation: "HOLD", approved_config_rev: 1 } });
    expect(drifted.handoff?.question).toMatch(/pinned configuration revision 1, but revision 2 is current/);
    const none = await run([grant(`${config.id}@2`, { invalidatedAt: at })]);
    expect(none).toMatchObject({ status: "ABSTAINED", handoff: { reason_code: "MISSING_EVIDENCE" }, result: { approved_config_rev: null } });
    expect(none.model_usage).toEqual([]);
    const approved = await run([grant(`${config.id}@1`), grant(`${config.id}@2`)]);
    expect(approved).toMatchObject({ status: "OK", result: { disposition_recommendation: "ACCEPT", approved_config_rev: 2 } });
  });

  it("returns nothing for an unknown PO line or one without a configuration", async () => {
    expect(await loader(null, config)("missing")).toBeNull();
    expect(await loader({ ...line, productConfigId: null }, config)("pol-pump-001")).toBeNull();
    expect(await loader(line, null)("pol-pump-001")).toBeNull();
  });
});
