import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NAMEPLATE_SCHEMA } from "./reader.js";
import { verifyReceipt } from "./specialist.js";
import { createWorldStoreReceivingLoader } from "./world-store.js";

const at = new Date("2026-12-01T00:00:00Z");
const line = { id: "pol-pump-001", productConfigId: "cfg-bg-e1510-125bc-950-1750", quantity: "2.000", version: 4, updatedAt: at };
const config = {
  id: "cfg-bg-e1510-125bc-950-1750", manufacturer: "Bell & Gossett (Xylem)", model: "1.25BC", revision: 2, createdAt: at,
  specs: { impeller_diameter_in: 9.5, curve_speed_rpm: 1750, market_frequency_hz: 60, motor: { voltageV: 208, phases: 3, ratedPowerKw: 3.73 } },
};
type Repos = Parameters<typeof createWorldStoreReceivingLoader>;
const loader = (poLine: unknown, cfg: unknown) => createWorldStoreReceivingLoader(
  () => ({ getPoLine: async () => poLine }) as unknown as ReturnType<Repos[0]>,
  () => ({ getProductConfiguration: async () => cfg }) as unknown as ReturnType<Repos[1]>,
);

describe("world-store receiving loader", () => {
  it("derives expected nameplate values from the PO line and its configuration, citing both records", async () => {
    const snap = await loader(line, config)("pol-pump-001");
    expect(snap?.po_line).toEqual({ id: "pol-pump-001", quantity: 2, revision: 4 });
    expect(snap?.approved_config).toEqual({ id: config.id, revision: 2 });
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

  it("returns nothing for an unknown PO line or one without a configuration", async () => {
    expect(await loader(null, config)("missing")).toBeNull();
    expect(await loader({ ...line, productConfigId: null }, config)("pol-pump-001")).toBeNull();
    expect(await loader(line, null)("pol-pump-001")).toBeNull();
  });
});
