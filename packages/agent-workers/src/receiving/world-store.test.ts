import { describe, expect, it } from "vitest";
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

  it("returns nothing for an unknown PO line or one without a configuration", async () => {
    expect(await loader(null, config)("missing")).toBeNull();
    expect(await loader({ ...line, productConfigId: null }, config)("pol-pump-001")).toBeNull();
    expect(await loader(line, null)("pol-pump-001")).toBeNull();
  });
});
