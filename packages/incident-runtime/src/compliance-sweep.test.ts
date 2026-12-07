import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SourceRefSchema } from "@pactline/domain";
import { complianceFindingRecords, findingsUnchanged, transcriptionDocuments, type ComplianceFindingRecord } from "@pactline/db";
import { recordPackageCompliance, type ComplianceSweepRepo } from "./compliance-sweep.js";

// The rows `seed()` writes for data/specs/pump-reference.json, held in memory.
const reference = JSON.parse(readFileSync(new URL("../../../data/specs/pump-reference.json", import.meta.url), "utf8")) as {
  requirements: {
    id: string; revision: number; package_id: string; duty_point: Record<string, unknown>;
    criteria: Array<{ id: string; predicate: Record<string, unknown>; mandatory: boolean; evidence_needed?: string; source_refs?: string[] }>;
  };
  product_configurations: Array<Record<string, unknown> & { id: string; manufacturer: string; family: string; model: string; source_refs: string[] }>;
  evidence_sources: Array<{ id: string }>;
};
const req = reference.requirements;
const BG = "cfg-bg-e1510-125bc-950-1750";
const TACO = "cfg-taco-fi1206d-625-1760";

type EvidenceRow = ReturnType<typeof seededEvidence>[number];

/** The evidence rows exactly as `seed()` inserts them. */
function seededEvidence() {
  return transcriptionDocuments(reference as never).map(({ document }) => ({
    id: document.id, kind: document.kind, publisher: document.publisher ?? null, title: document.title ?? null,
    documentName: document.documentName ?? null, revision: document.revision ?? null, locator: document.locator ?? null,
    uri: document.uri ?? null, contentHash: document.contentHash ?? null, trustTier: document.trustTier,
    retrievedAt: document.retrievedAt ?? null, expiresAt: null, metadata: document.metadata ?? null,
  }));
}

/** The rows a database seeded before ANC-101 holds: section text only, nothing S3 can cite. */
const unlocated = (rows: EvidenceRow[]): EvidenceRow[] =>
  rows.map((row) => ({ ...row, locator: null, metadata: { locator: row.metadata?.locator } }));

function seededRepo(opts: { pumps?: boolean; evidence?: EvidenceRow[] } = {}) {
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
  const state = { evidence: opts.evidence ?? seededEvidence() };
  const recorded: ComplianceFindingRecord[] = [];
  const repo = {
    getActiveRequirementSet: async (packageId: string) => (packageId === set.packageId ? set : null),
    getRequirementSet: async (id: string) => (id === set.id ? set : null),
    listRequirements: async (id: string) => requirements.filter((r) => r.requirementSetId === id),
    getProductConfiguration: async (id: string) => configs.find((c) => c.id === id) ?? null,
    listProductConfigurations: async (_limit: number, after?: { id: string }) => (after ? [] : configs),
    getEvidenceSource: async (id: string) => state.evidence.find((e) => e.id === id) ?? null,
    // The real repo runs the same comparison against the stored findings, newest first, in one transaction.
    recordComplianceResult: async (envelope: unknown, { skipUnchanged }: { skipUnchanged?: boolean } = {}) => {
      const rows = complianceFindingRecords(envelope);
      const first = rows[0];
      const stored = recorded.filter((r) => r.productConfigId === first?.productConfigId && r.productConfigRevision === first?.productConfigRevision
        && r.requirementSetRevision === first?.requirementSetRevision && r.evaluatorVersion === first?.evaluatorVersion).reverse();
      if (skipUnchanged && stored.length && findingsUnchanged(stored, rows)) return 0;
      recorded.push(...rows);
      return rows.length;
    },
  } as unknown as ComplianceSweepRepo;
  return { repo, recorded, state };
}

const NOW = () => new Date("2026-12-07T00:00:00Z");
const cells = (rows: readonly ComplianceFindingRecord[]) =>
  Object.fromEntries(rows.map((r) => [`${r.productConfigId} ${r.requirementId}`, [r.result, r.evidenceRefs]]));
const NO_SPEC_CLAUSE = "This check needs the cited specification clause and all supporting submittal readings with page and bounding box.";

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

  it("adds nothing when the same revisions are swept again over the same evidence", async () => {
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

describe("seeded evidence locators (ANC-101)", () => {
  it("makes the four manufacturer documents citable and leaves the two unread NPS documents uncitable", () => {
    const citable = seededEvidence().flatMap((row) => {
      const ref = SourceRefSchema.safeParse({
        ref_id: row.id, kind: row.kind, uri: row.uri, title: row.title, publisher: row.publisher ?? undefined,
        retrieved_at: row.retrievedAt?.toISOString(), content_hash: row.contentHash ?? undefined, locator: row.locator,
        excerpt: row.metadata?.excerpt, trust_tier: row.trustTier,
      });
      return ref.success && ref.data.locator.page && ref.data.locator.bbox ? [[row.id, ref.data.locator.page, ref.data.excerpt]] : [];
    });
    expect(citable).toEqual([
      ["doc-bg-e1510-curve", 10, "1.25BC 1750 RPM"],
      ["doc-bg-e1510-submittal", 1, "1.25BC Series e-1510 Centrifugal Pumps - Base Mounted"],
      ["doc-taco-fi1206d-curve", 2, "FI Series | Model: 1206D | 1760 RPM"],
      ["doc-taco-fi1206d-submittal", 1, "Submittal No: 301-1400D | Model: 1206D | RPM: 1760 - 60 Hz"],
    ]);
    const nps = seededEvidence().filter((row) => row.id.startsWith("doc-nps-"));
    expect(nps.map((row) => [row.id, row.locator, row.contentHash, row.metadata?.excerpt])).toEqual([
      ["doc-nps-schedule-m1", { section: "Sheet M1, Pump Schedule, CHWP-1 row" }, null, undefined],
      ["doc-nps-construction-specifications", { section: "Section 01 11 00, Summary of Work, and Division 23 thermal insulation" }, null, undefined],
    ]);
    for (const row of nps) expect(row.metadata?.citation_gap).toMatch(/HTTP 403/);
  });

  it("gives the exact verdict per configuration and requirement over the located seed evidence", async () => {
    const { repo, recorded } = seededRepo();
    await recordPackageCompliance(repo, req.package_id, NOW);
    // Every check cites the NPS schedule (sheet M1) as its spec clause, and that PDF has not been read, so S3 has no
    // spec citation and abstains on all of them. Head and efficiency cite the located curve; nothing else has
    // configuration evidence (no motor data, no pump-type or insulation attribute).
    expect(cells(recorded)).toEqual({
      [`${BG} pump-type`]: ["UNKNOWN", []],
      [`${BG} head-at-duty`]: ["UNKNOWN", ["bg-e1510-curve"]],
      [`${BG} pump-efficiency-at-duty`]: ["UNKNOWN", ["bg-e1510-curve"]],
      [`${BG} motor-power`]: ["UNKNOWN", []],
      [`${BG} motor-voltage`]: ["UNKNOWN", []],
      [`${BG} motor-phase`]: ["UNKNOWN", []],
      [`${BG} motor-frequency`]: ["UNKNOWN", []],
      [`${BG} pump-insulation`]: ["UNKNOWN", []],
      [`${BG} pump-insulation-jacketing`]: ["UNKNOWN", []],
      [`${TACO} pump-type`]: ["UNKNOWN", []],
      [`${TACO} head-at-duty`]: ["UNKNOWN", ["taco-fi1206d-curve"]],
      [`${TACO} pump-efficiency-at-duty`]: ["UNKNOWN", ["taco-fi1206d-curve"]],
      [`${TACO} motor-power`]: ["UNKNOWN", []],
      [`${TACO} motor-voltage`]: ["UNKNOWN", []],
      [`${TACO} motor-phase`]: ["UNKNOWN", []],
      [`${TACO} motor-frequency`]: ["UNKNOWN", []],
      [`${TACO} pump-insulation`]: ["UNKNOWN", []],
      [`${TACO} pump-insulation-jacketing`]: ["UNKNOWN", []],
    });
    for (const row of recorded.filter((r) => r.evidenceRefs.length)) expect(row.explanation).toBe(NO_SPEC_CLAUSE);
    for (const row of recorded.filter((r) => !r.evidenceRefs.length)) expect(row.explanation).not.toBe(NO_SPEC_CLAUSE);
  });

  it("records the new findings when a database seeded before ANC-101 is swept over the located evidence", async () => {
    const { repo, recorded, state } = seededRepo({ evidence: unlocated(seededEvidence()) });
    await recordPackageCompliance(repo, req.package_id, NOW);
    expect(recorded.every((r) => r.result === "UNKNOWN" && r.evidenceRefs.length === 0)).toBe(true);

    state.evidence = seededEvidence();
    const rerun = await recordPackageCompliance(repo, req.package_id, NOW);
    expect(rerun.configurations).toEqual([BG, TACO].map((id) => ({ product_config_id: id, recorded: req.criteria.length })));
    expect(cells(recorded.slice(-2 * req.criteria.length))[`${BG} head-at-duty`]).toEqual(["UNKNOWN", ["bg-e1510-curve"]]);

    const third = await recordPackageCompliance(repo, req.package_id, NOW);
    expect(third.configurations.every((c) => c.recorded === 0)).toBe(true);
  });

  it("would cite real PASS and FAIL verdicts once the schedule clause is located (test double, not seed data)", async () => {
    // Stands in for the unread NPS sheet M1 to show the manufacturer citations alone are enough. The page, box and
    // excerpt below are placeholders for this test only; the seed never carries them.
    const evidence = seededEvidence().map((row) => row.id !== "doc-nps-schedule-m1" ? row : {
      ...row, locator: { page: 1, bbox: [0.1, 0.1, 0.9, 0.2] }, contentHash: `sha256:${"0".repeat(64)}`,
      metadata: { excerpt: "TEST DOUBLE" },
    });
    const { repo, recorded } = seededRepo({ evidence });
    await recordPackageCompliance(repo, req.package_id, NOW);
    const verdicts = Object.fromEntries(recorded.map((r) => [`${r.productConfigId} ${r.requirementId}`, r.result]));
    expect(verdicts).toMatchObject({
      [`${BG} head-at-duty`]: "PASS",
      [`${BG} pump-efficiency-at-duty`]: "PASS",
      [`${TACO} head-at-duty`]: "FAIL",
      [`${TACO} pump-efficiency-at-duty`]: "PASS",
    });
    expect(recorded.filter((r) => !["head-at-duty", "pump-efficiency-at-duty"].includes(r.requirementId)).every((r) => r.result === "UNKNOWN")).toBe(true);
    expect(recorded.find((r) => r.productConfigId === BG && r.requirementId === "head-at-duty")?.evidenceRefs)
      .toEqual(["nps-schedule-m1", "bg-e1510-curve"]);
  });
});
