import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { complianceFindingRecords, transcriptionDocuments, type ComplianceFindingRecord } from "@pactline/db";
import { recordPackageCompliance, type ComplianceSweepRepo } from "./compliance-sweep.js";

// The rows `seed()` writes for data/specs/pump-reference.json, held in memory.
const reference = JSON.parse(readFileSync(new URL("../../../data/specs/pump-reference.json", import.meta.url), "utf8")) as {
  requirements: {
    id: string; revision: number; package_id: string; duty_point: Record<string, unknown>;
    criteria: Array<{ id: string; predicate: Record<string, unknown>; mandatory: boolean; evidence_needed?: string; source_refs?: string[] }>;
  };
  product_configurations: Array<Record<string, unknown> & { id: string; manufacturer: string; family: string; model: string; source_refs: string[] }>;
};
const req = reference.requirements;

function seededRepo(opts: { pumps?: boolean } = {}) {
  const set = {
    id: req.id, packageId: req.package_id, revision: req.revision, dutyPoint: req.duty_point, scopeNote: null, status: "APPROVED",
    approvedBy: "fixture", approvedAt: new Date("2026-11-27T00:00:00Z"), sourceRefs: [], createdAt: new Date("2026-11-27T00:00:00Z"),
  };
  const requirements = req.criteria.map((c) => ({
    id: c.id, requirementSetId: req.id, code: c.id, kind: String(c.predicate.field ?? c.id), predicate: c.predicate,
    mandatory: c.mandatory, tolerance: null, appliesWhen: null, evidenceNeeded: c.evidence_needed ?? null, sourceRefs: c.source_refs ?? [],
  }));
  const configs = reference.product_configurations.map((c) => ({
    id: c.id, manufacturer: c.manufacturer, family: c.family, model: `${c.family} ${c.model}`, revision: 1,
    equipmentType: opts.pumps === false ? "AHU" : "CENTRIFUGAL_PUMP", specs: c, sourceRefs: c.source_refs, trustTier: "AUTHENTIC",
    createdAt: new Date("2026-11-27T00:00:00Z"),
  }));
  const evidence = transcriptionDocuments(reference as never).map(({ document }) => ({
    id: document.id, kind: document.kind, publisher: document.publisher ?? null, title: document.title ?? null,
    documentName: document.documentName ?? null, revision: null, locator: null, uri: document.uri ?? null,
    contentHash: document.contentHash ?? null, trustTier: document.trustTier, retrievedAt: document.retrievedAt ?? null,
    expiresAt: null, metadata: document.metadata ?? null,
  }));
  const recorded: ComplianceFindingRecord[] = [];
  const repo = {
    getActiveRequirementSet: async (packageId: string) => (packageId === set.packageId ? set : null),
    getRequirementSet: async (id: string) => (id === set.id ? set : null),
    listRequirements: async (id: string) => requirements.filter((r) => r.requirementSetId === id),
    getProductConfiguration: async (id: string) => configs.find((c) => c.id === id) ?? null,
    listProductConfigurations: async (_limit: number, after?: { id: string }) => (after ? [] : configs),
    getEvidenceSource: async (id: string) => evidence.find((e) => e.id === id) ?? null,
    // The real repo inserts these rows once per revision and evaluator version, in one transaction.
    recordComplianceResult: async (envelope: unknown, { once }: { once?: boolean } = {}) => {
      const rows = complianceFindingRecords(envelope);
      const seen = recorded.some((r) => r.productConfigId === rows[0]?.productConfigId && r.productConfigRevision === rows[0]?.productConfigRevision
        && r.requirementSetRevision === rows[0]?.requirementSetRevision && r.evaluatorVersion === rows[0]?.evaluatorVersion);
      if (once && seen) return 0;
      recorded.push(...rows);
      return rows.length;
    },
  } as unknown as ComplianceSweepRepo;
  return { repo, recorded };
}

const NOW = () => new Date("2026-12-07T00:00:00Z");

describe("recordPackageCompliance (ANC-97)", () => {
  it("records S3's verdict on every requirement for each seeded pump configuration, pinned to their revisions", async () => {
    const { repo, recorded } = seededRepo();
    const result = await recordPackageCompliance(repo, req.package_id, NOW);
    const configIds = reference.product_configurations.map((c) => c.id);
    expect(result).toEqual({
      requirement_set_id: req.id,
      configurations: configIds.map((id) => ({ product_config_id: id, recorded: req.criteria.length })),
    });
    expect(recorded).toHaveLength(configIds.length * req.criteria.length);
    for (const row of recorded) {
      expect(row).toMatchObject({ requirementSetId: req.id, requirementSetRevision: req.revision, productConfigRevision: 1, evaluatorVersion: "spec_submittal_compliance@1.0.0" });
    }
  });

  it("keeps every check UNKNOWN when the seeded evidence carries no page-and-box citation, never PASS", async () => {
    const { repo, recorded } = seededRepo();
    await recordPackageCompliance(repo, req.package_id, NOW);
    // The seed's evidence rows have no structured locator or excerpt, so S3 cannot cite them and abstains.
    expect(new Set(recorded.map((r) => r.result))).toEqual(new Set(["UNKNOWN"]));
    expect(recorded.every((r) => r.explanation.length > 0)).toBe(true);
  });

  it("adds nothing when the same revisions are swept again", async () => {
    const { repo, recorded } = seededRepo();
    await recordPackageCompliance(repo, req.package_id, NOW);
    const again = await recordPackageCompliance(repo, req.package_id, NOW);
    expect(again.configurations.every((c) => c.recorded === 0)).toBe(true);
    expect(recorded).toHaveLength(reference.product_configurations.length * req.criteria.length);
  });

  it("records nothing for a package without an approved requirement set, or for non-pump configurations", async () => {
    const { repo, recorded } = seededRepo();
    expect(await recordPackageCompliance(repo, "pkg-unknown", NOW)).toEqual({ requirement_set_id: null, configurations: [] });
    const other = seededRepo({ pumps: false });
    expect((await recordPackageCompliance(other.repo, req.package_id, NOW)).configurations).toEqual([]);
    expect([...recorded, ...other.recorded]).toEqual([]);
  });
});
