import { describe, expect, it } from "vitest";
import { prequalifyVendor, VendorRegistryCacheSchema } from "./index.js";
import type { RegistrySnapshot } from "./types.js";

const now = () => new Date("2026-12-01T10:00:00Z");
const vendor = { name: "Sandbox Circuit Pump Supply", gstin: "00ZZZZZ0000Z0Z0" };
const request = { vendor, jurisdiction: "IN", scope: "supply" } as const;

function record(overrides: Partial<RegistrySnapshot> = {}): RegistrySnapshot {
  return {
    vendor,
    jurisdiction: "IN",
    scope: "both",
    dimension: "debarment",
    observation: "active",
    source: {
      kind: "public_registry",
      uri: "sandbox://registry/exclusions",
      title: "Sandbox exclusions snapshot",
      publisher: "Sandbox registry",
      retrieved_at: "2026-11-30T10:00:00Z",
      trust_tier: "synthetic",
      locator: { row: 1 },
    },
    record_text: "Sandbox Circuit Pump Supply | 00ZZZZZ0000Z0Z0 | Active debarment",
    ...overrides,
  };
}

describe("vendor pre-qualification", () => {
  it("cites an exact-ID debarment, flags missing BIS evidence, and asks for missing financials", async () => {
    const registry = VendorRegistryCacheSchema.parse([record()]);
    const result = await prequalifyVendor(request, { registry, now });
    expect(result.result).toMatchObject({ overall: "FAIL", match_confidence: 1, possible_matches: [] });
    expect(result.result.scorecard).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: "debarment", status: "FAIL", confidence: expect.objectContaining({ score: 0.5 }), evidence: [result.evidence[0]?.ref_id] }),
      expect.objectContaining({ dimension: "certification", status: "FLAG", evidence: [] }),
      expect.objectContaining({ dimension: "financial", status: "UNKNOWN", evidence: [] }),
    ]));
    expect(result.evidence[0]).toMatchObject({ retrieved_at: registry[0]?.source.retrieved_at, excerpt: registry[0]?.record_text, trust_tier: "synthetic" });
    expect(result.status).toBe("NEEDS_HUMAN");
    expect(result.model_usage).toEqual([]);
    expect(result.result.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("treats a matching name as a possible match and discards a contradictory official ID", async () => {
    const registry = [record()];
    const possible = await prequalifyVendor({ ...request, vendor: { name: vendor.name } }, { registry, now });
    expect(possible.result.overall).toBe("UNKNOWN");
    expect(possible.result.possible_matches).toHaveLength(1);
    expect(possible.evidence).toEqual([]);
    expect(possible.handoff?.reason_code).toBe("LOW_CONFIDENCE");
    expect(possible.result.scorecard.every((row) => row.status === "UNKNOWN")).toBe(true);
    const contradictory = await prequalifyVendor({ ...request, vendor: { ...vendor, gstin: "00YYYYY0000Y0Z0" } }, { registry, now });
    expect(contradictory.result.possible_matches).toEqual([]);
    expect(contradictory.result.overall).toBe("UNKNOWN");
  });

  it("uses the canonical vendor for EntityRef inputs and emits a cited debarment assertion", async () => {
    const result = await prequalifyVendor({ ...request, vendor: { type: "vendor", id: "pl:vendor:ven-002", external_ids: { gstin: "00YYYYY0000Y0Z0" } } }, {
      registry: [record()], now,
      getVendorIdentity: async (id) => id === "ven-002" ? vendor : null,
    });
    expect(result.assertions).toEqual([expect.objectContaining({ claim_key: "vendor.pl:vendor:ven-002.debarred", value: true, refs: [result.evidence[0]?.ref_id] })]);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: "PREQUAL.DEBARMENT.FAIL", severity: "BLOCKER" }));
  });

  it("uses the latest eligible snapshot and excludes future, expired and install-only records", async () => {
    const old = record();
    const cleared = record({ observation: "clear", record_text: "00ZZZZZ0000Z0Z0 | No active exclusions", source: { ...old.source, retrieved_at: "2026-12-01T05:00:00Z" } });
    const future = record({ source: { ...old.source, retrieved_at: "2026-12-02T00:00:00Z" } });
    const expired = record({ source: { ...old.source, uri: "sandbox://registry/other", expires_at: "2026-12-01T00:00:00Z" } });
    const registry = [old, cleared, future, expired, record({ scope: "install" })];
    const result = await prequalifyVendor(request, { registry, now });
    expect(result.evidence.map((ref) => ref.excerpt)).toEqual([cleared.record_text]);
    expect(result.result.scorecard.find((row) => row.dimension === "debarment")?.status).toBe("PASS");
    const replay = await prequalifyVendor(request, { registry: [...registry].reverse(), now });
    expect(replay.idempotency_key).toBe(result.idempotency_key);
  });

  it("does not clear a separate exclusion at another locator on the same registry page", async () => {
    const active = record();
    const cleared = record({
      observation: "clear",
      record_text: "00ZZZZZ0000Z0Z0 | Order B cleared",
      source: { ...active.source, locator: { row: 2 }, retrieved_at: "2026-12-01T05:00:00Z" },
    });
    const result = await prequalifyVendor(request, { registry: [active, cleared], now });

    expect(result.result.scorecard.find((row) => row.dimension === "debarment")?.status).toBe("FAIL");
    expect(result.evidence.map((ref) => ref.excerpt)).toContain(active.record_text);
  });

  it("requests a refresh when an older primary snapshot has no explicit validity date", async () => {
    const active = record();
    const registry = [record({
      source: { ...active.source, retrieved_at: "2025-12-01T10:00:00Z", trust_tier: "primary" },
    })];
    const result = await prequalifyVendor(request, { registry, now });

    expect(result.result.scorecard.find((row) => row.dimension === "debarment")).toMatchObject({
      status: "UNKNOWN", confidence: { tier: "INSUFFICIENT_EVIDENCE" }, evidence: [],
    });
    expect(result.handoff).toMatchObject({ reason_code: "MISSING_EVIDENCE", question: expect.stringContaining("debarment") });
    const documented = { ...registry[0]!, source: { ...registry[0]!.source, expires_at: "2026-12-02T00:00:00Z" } };
    const current = await prequalifyVendor(request, { registry: [documented], now });
    expect(current.result.scorecard.find((row) => row.dimension === "debarment")?.status).toBe("FAIL");
  });

  it("updates the same registry order by stable ID when its locator changes", async () => {
    const active = record({ record_id: "order-A" });
    const cleared = record({
      record_id: active.record_id,
      observation: "clear",
      record_text: "00ZZZZZ0000Z0Z0 | Order A cleared",
      source: { ...active.source, locator: { row: 2 }, retrieved_at: "2026-12-01T05:00:00Z" },
    });
    const result = await prequalifyVendor(request, { registry: VendorRegistryCacheSchema.parse([active, cleared]), now });

    expect(result.result.scorecard.find((row) => row.dimension === "debarment")?.status).toBe("PASS");
    expect(result.evidence).toMatchObject([{ excerpt: cleared.record_text, expires_at: "2027-03-01T05:00:00.000Z" }]);
  });

  it("rejects a cache entry that assigns a record to an ID absent from its citation", () => {
    expect(VendorRegistryCacheSchema.safeParse([record({ record_text: "00YYYYY0000Y0Z0 | Active debarment" })]).success).toBe(false);
  });

  it("matches US registry records by UEI and rejects incomplete registration IDs", async () => {
    const usVendor = { name: "Sandbox US Pump Supply", sam_uei: "A1B2C3D4E5F6" };
    const registry = VendorRegistryCacheSchema.parse([record({
      vendor: usVendor, jurisdiction: "US", dimension: "registration", observation: "inactive",
      record_text: "Sandbox US Pump Supply | A1B2C3D4E5F6 | Inactive registration",
    })]);
    const result = await prequalifyVendor({ vendor: usVendor, jurisdiction: "US", scope: "install" }, { registry, now });
    expect(result.result).toMatchObject({ overall: "FAIL", match_confidence: 1 });
    expect(VendorRegistryCacheSchema.safeParse([record({
      vendor: { ...vendor, gstin: "000" }, record_text: "000 | Active debarment",
    })]).success).toBe(false);
  });
});
