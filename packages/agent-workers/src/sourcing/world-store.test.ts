import { describe, expect, it, vi } from "vitest";
import { worldStoreDiscoverySource } from "./world-store.js";

const now = new Date("2026-12-01T00:00:00Z");
const configuration = {
  id: "cfg-pump-a", revision: 2, manufacturer: "Example Pumps", family: "X", model: "A",
  equipmentType: "CENTRIFUGAL_PUMP", specs: {
    model: "A", impellerDiameterMm: 100, speedRpm: 1750, fluid: "WATER",
    curve: { evidenceRef: "curve-a", conditions: { model: "A", impellerDiameterMm: 100, speedRpm: 1750, fluid: "WATER" }, points: [{ flowM3h: 1, headM: 20 }] },
  }, sourceRefs: [], trustTier: "AUTHENTIC", createdAt: now,
};

function setup() {
  const requirementSet = {
    id: "reqset-a", packageId: "pkg-a", revision: 3, status: "APPROVED", approvedBy: "eng", approvedAt: now,
    dutyPoint: { fluid: "WATER" }, scopeNote: null, sourceRefs: [], createdAt: now,
  };
  const offer = {
    id: "offer-a", revision: 4, projectId: "project-a", vendorId: "vendor-a", productConfigId: "cfg-pump-a",
    quantity: "2.000", unitPrice: "19.99", currency: "USD", quotedArrivalDate: "2026-12-20", leadTimeDays: null,
    quotedAt: now, expiresAt: new Date("2026-12-10T00:00:00Z"), evidenceRef: "sandbox://quotes/offer-a/v4",
    availabilityStatus: null, isSandbox: true,
  };
  const engineering = {
    getRequirementSet: vi.fn().mockResolvedValue(requirementSet),
    getActiveRequirementSet: vi.fn().mockResolvedValue(requirementSet),
    listRequirements: vi.fn().mockResolvedValue([{ id: "head", requirementSetId: "reqset-a", code: "head", kind: "NUMERIC", predicate: { field: "head", operator: "GTE", value: 10, unit: "m" }, mandatory: true, tolerance: null, appliesWhen: null, evidenceNeeded: null, sourceRefs: [] }]),
    listProductConfigurations: vi.fn().mockResolvedValue([configuration]),
    getEvidenceSource: vi.fn().mockResolvedValue(null),
    listSupplierOffers: vi.fn().mockResolvedValue([offer]),
  };
  const procurement = { getEquipmentPackage: vi.fn().mockResolvedValue({ id: "pkg-a", projectId: "project-a", activeRequirementSetId: "reqset-a" }) };
  return { engineering, procurement };
}

const request = {
  project_id: "project-a", requirement_set_id: "reqset-a", quantity: 1, need_by: "2026-12-25",
  acceptable_manufacturers: [], supplier_ids: [], constraints: {}, max_candidates: 10,
};

describe("WorldStore discovery source", () => {
  it("returns recorded offers with a valid derived cite and the quoted price", async () => {
    const world = setup();
    const source = worldStoreDiscoverySource(world);
    const result = await source.load(request, now);
    expect(result?.candidates[0]?.offers).toHaveLength(1);
    expect(result?.candidates[0]?.offers[0]).toMatchObject({
      id: "offer-a", revision: 4, unitPrice: "19.99", isSandbox: true, source: {
        kind: "derived", trust_tier: "derived", uri: "sandbox://quotes/offer-a/v4",
        title: expect.stringContaining("sandbox"), locator: {}, excerpt: "",
      },
    });
  });

  it("rejects a requirement set whose package belongs to another project", async () => {
    const world = setup();
    world.procurement.getEquipmentPackage.mockResolvedValue({ id: "pkg-a", projectId: "other-project" });
    expect(await worldStoreDiscoverySource(world).load(request, now)).toBeNull();
  });
});
