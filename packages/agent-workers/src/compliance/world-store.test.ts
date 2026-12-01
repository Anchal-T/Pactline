import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createWorldStoreComplianceLoader } from "./world-store.js";

type Reader = ReturnType<Parameters<typeof createWorldStoreComplianceLoader>[0]>;
type Evidence = NonNullable<Awaited<ReturnType<Reader["getEvidenceSource"]>>>;

const reference = JSON.parse(readFileSync(new URL("../../../../data/specs/pump-reference.json", import.meta.url), "utf8"));
const config = reference.product_configurations[0];
const requirementSet = reference.requirements;
const now = new Date("2026-11-27T00:00:00Z");
const hash = "a".repeat(64);

function evidence(id: string, kind: string, metadata: Evidence["metadata"] = null): Evidence {
  return {
    id,
    kind,
    publisher: null,
    title: id,
    documentName: null,
    revision: null,
    locator: { page: 1, bbox: [0.1, 0.2, 0.7, 0.4] },
    uri: `doc://${id}`,
    contentHash: hash,
    trustTier: "primary",
    retrievedAt: now,
    expiresAt: null,
    metadata,
  };
}

function document(id: string, configRevision: number, contentHash = hash): Evidence {
  return evidence(id, "submittal", {
    product_config_id: config.id,
    product_config_revision: configRevision,
    document_layout: {
      doc_id: id,
      metadata: {
        doc_id: id,
        kind: "submittal",
        filename: "submittal.pdf",
        content_hash: contentHash,
        uploaded_at: now.toISOString(),
        page_count: 1,
        size_bytes: 230,
        mime_type: "application/pdf",
      },
      blocks: [{ page: 1, bbox: { x0: 0.1, y0: 0.2, x1: 0.7, y1: 0.4 }, text: "Motor rated 208 V" }],
      full_text: "A projection outside the located blocks",
    },
  });
}

function makeReader(options: { status?: string; fluid?: string; sources?: Evidence[] } = {}) {
  const getRequirementSet = vi.fn<Reader["getRequirementSet"]>().mockResolvedValue({
    id: requirementSet.id,
    revision: requirementSet.revision,
    packageId: requirementSet.package_id,
    status: options.status ?? "APPROVED",
    approvedBy: "engineer",
    approvedAt: now,
    dutyPoint: { ...requirementSet.duty_point, fluid: options.fluid ?? "WATER" },
    scopeNote: null,
    sourceRefs: [],
    createdAt: now,
  });
  const listRequirements = vi.fn<Reader["listRequirements"]>().mockResolvedValue(requirementSet.criteria.map((rule: {
    id: string; mandatory: boolean; predicate: { field: string }; source_refs: string[];
  }) => ({
    id: rule.id,
    requirementSetId: requirementSet.id,
    code: rule.id,
    kind: rule.predicate.field,
    predicate: rule.predicate,
    mandatory: rule.mandatory,
    tolerance: null,
    appliesWhen: null,
    evidenceNeeded: null,
    sourceRefs: rule.source_refs,
  })));
  const getProductConfiguration = vi.fn<Reader["getProductConfiguration"]>().mockResolvedValue({
    id: config.id,
    revision: 1,
    manufacturer: config.manufacturer,
    family: config.family,
    model: config.model,
    equipmentType: "CENTRIFUGAL_PUMP",
    specs: config,
    sourceRefs: config.source_refs,
    trustTier: "AUTHENTIC",
    createdAt: now,
  });
  const sources = [
    evidence("doc-nps-schedule-m1", "spec_section", { excerpt: "CHWP-1 60 GPM 80 FT" }),
    evidence("doc-bg-e1510-curve", "curve", { excerpt: "1.25BC" }),
    ...(options.sources ?? []),
  ];
  const getEvidenceSource = vi.fn<Reader["getEvidenceSource"]>().mockImplementation(async (id) =>
    sources.find((source) => source.id === id) ?? null,
  );
  return { getRequirementSet, listRequirements, getProductConfiguration, getEvidenceSource };
}

const input = { requirement_set_id: requirementSet.id, product_config_id: config.id };

describe("WorldStore compliance source", () => {
  it("projects the seeded units, error estimates and per-rule evidence on the approved revision", async () => {
    const load = createWorldStoreComplianceLoader(() => makeReader());
    const snapshot = await load(input);
    expect(snapshot?.requirementSet.requirements).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "head-at-duty", kind: "HEAD_AT_FLOW", minHeadM: 24.384 }),
      expect.objectContaining({ id: "motor-voltage", kind: "NUMERIC", property: "compatible_supply_voltage" }),
    ]));
    expect(snapshot?.configuration.curve?.points[1]?.headM).toBeCloseTo(30.3276);
    expect(snapshot?.errorBands?.["head-at-duty"]).toBeCloseTo(0.6096);
    expect(snapshot?.specSources["head-at-duty"]?.locator).toMatchObject({ page: 1, bbox: [0.1, 0.2, 0.7, 0.4] });
    expect(snapshot?.submittalSources["bg-e1510-curve"]?.content_hash).toBe(`sha256:${hash}`);
  });

  it("refuses draft rules and withholds a water curve for a glycol duty", async () => {
    const draft = makeReader({ status: "DRAFT" });
    expect(await createWorldStoreComplianceLoader(() => draft)(input)).toBeNull();
    expect(draft.listRequirements).not.toHaveBeenCalled();

    const otherDuty = createWorldStoreComplianceLoader(() => makeReader({ fluid: "GLYCOL" }));
    expect(await otherDuty(input)).toMatchObject({ configuration: { curve: undefined } });
  });

  it("accepts only document layouts pinned to this configuration and content hash", async () => {
    const load = createWorldStoreComplianceLoader(() => makeReader({
      sources: [
        document("doc-current-layout", 1),
        document("doc-old-layout", 2),
        document("doc-hash-mismatch", 1, "b".repeat(64)),
      ],
    }));
    const snapshot = await load({
      ...input,
      evidence_refs: ["current-layout", "doc-current-layout", "old-layout", "hash-mismatch"],
    });
    expect(snapshot?.layouts).toEqual([
      expect.objectContaining({
        doc_id: "doc-current-layout",
        metadata: expect.objectContaining({ content_hash: `sha256:${hash}` }),
        full_text: "Motor rated 208 V",
      }),
    ]);
  });
});
