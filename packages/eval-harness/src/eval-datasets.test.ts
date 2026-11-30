import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const evaluationRoot = resolve(root, "data/eval");
const verdicts = ["PASS", "FAIL", "UNKNOWN", "NOT_APPLICABLE"];

interface CaseSource {
  id: string;
  kind: string;
  path?: string;
  url?: string;
}

interface CaseInput {
  id: string;
  tags: string[];
  inputs: Record<string, unknown>;
  sources: CaseSource[];
}

interface CaseLabels {
  caseId: string;
  findings: Array<{
    criterion: string;
    mandatory: boolean;
    verdict: string;
    rationale: string;
    evidence: Array<{ sourceId: string; locator: string }>;
  }>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function loadCases(split: "dev" | "heldout") {
  const splitPath = resolve(evaluationRoot, split);
  return readdirSync(splitPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({
      name,
      input: readJson<CaseInput>(resolve(splitPath, name, "case.json")),
      labels: readJson<CaseLabels>(resolve(splitPath, name, "expected.json")),
    }));
}

function* sourceFiles(path: string): Generator<string> {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(child);
    if (entry.isFile() && /\.(?:[cm]?[jt]sx?|json|md|txt)$/.test(entry.name)) yield child;
  }
}

function manufacturerDocuments(cases: ReturnType<typeof loadCases>): Set<string> {
  const documents = cases.flatMap(({ input }) =>
    input.sources.filter((source) => source.kind === "MANUFACTURER"),
  );
  return new Set(documents.map(({ id, url: address }) => {
    if (!address) throw new Error(`Manufacturer source ${id} requires a public URL`);
    const url = new URL(address);
    return `${url.hostname}${url.pathname}`;
  }));
}

describe("specialist evaluation datasets", () => {
  const dev = loadCases("dev");
  const heldout = loadCases("heldout");

  it("pairs each case with separately stored labels and resolvable evidence", () => {
    expect(dev.length).toBeGreaterThan(0);
    expect(heldout.length).toBeGreaterThan(0);
    const cases = [...dev, ...heldout];
    expect(new Set(cases.map(({ name }) => name)).size).toBe(cases.length);

    for (const { name, input, labels } of cases) {
      expect(input.id).toBe(name);
      expect(labels.caseId).toBe(name);
      expect(input.tags.length).toBeGreaterThan(0);
      expect(input.tags.filter((tag) => verdicts.includes(tag.toUpperCase()))).toEqual([]);
      expect(Object.keys(input.inputs).length).toBeGreaterThan(0);
      expect(input).not.toHaveProperty("findings");
      expect(input.inputs).not.toHaveProperty("expected_extraction");
      expect(input.inputs).not.toHaveProperty("missing_evidence");
      expect(JSON.stringify(input)).not.toContain("expected.json");

      const sourceIds = new Set(input.sources.map((source) => source.id));
      expect(sourceIds.size).toBe(input.sources.length);
      if (Array.isArray(input.inputs.document_source_ids)) {
        for (const id of input.inputs.document_source_ids) expect(sourceIds.has(id)).toBe(true);
      }
      for (const source of input.sources) {
        expect(source.id.trim()).not.toBe("");
        expect(["MANUFACTURER", "PROJECT", "SANDBOX"]).toContain(source.kind);
        expect(source.path || source.url).toBeTruthy();
        if (source.url) expect(new URL(source.url).protocol).toBe("https:");
        if (source.path) {
          const localPath = resolve(root, source.path);
          expect(isAbsolute(source.path)).toBe(false);
          expect(relative(root, localPath).startsWith(`..${sep}`)).toBe(false);
          expect(statSync(localPath).isFile()).toBe(true);
        }
      }

      expect(labels.findings.length).toBeGreaterThan(0);
      const criteria = new Set(labels.findings.map((finding) => finding.criterion));
      expect(criteria.size).toBe(labels.findings.length);
      if (Array.isArray(input.inputs.slot_requests)) {
        const unlabelledSlots = input.inputs.slot_requests.filter((slot) => !criteria.has(slot));
        expect(unlabelledSlots, name).toEqual([]);
      }
      for (const finding of labels.findings) {
        expect(finding.criterion.trim()).not.toBe("");
        expect(typeof finding.mandatory).toBe("boolean");
        expect(verdicts).toContain(finding.verdict);
        expect(finding.rationale.trim()).not.toBe("");
        expect(finding.evidence.length).toBeGreaterThan(0);
        for (const evidence of finding.evidence) {
          expect(sourceIds.has(evidence.sourceId)).toBe(true);
          expect(evidence.locator.trim()).not.toBe("");
        }
      }
    }
  });

  it("reserves unseen manufacturer documents and the required edge cases for held-out evaluation", () => {
    const devDocuments = manufacturerDocuments(dev);
    const heldoutDocuments = manufacturerDocuments(heldout);
    const heldoutDatasheets = [...heldoutDocuments].filter((document) => document.endsWith(".pdf"));
    expect(heldoutDatasheets.length).toBeGreaterThanOrEqual(2);
    for (const document of heldoutDocuments) expect(devDocuments.has(document)).toBe(false);

    const tags = heldout.flatMap(({ input }) => input.tags);
    expect(tags).toEqual(expect.arrayContaining(["scanned-submittal", "glycol", "mixed-rpm"]));
  });

  it("keeps held-out dataset references out of application and agent source", () => {
    const promptRoots = ["apps/api/src", "apps/mcp/src", "packages/agent-workers/src"];
    const heldoutPath = /data[\\/]eval[\\/]heldout\b/i;
    for (const { input } of dev) expect(JSON.stringify(input)).not.toMatch(heldoutPath);
    for (const promptRoot of promptRoots) {
      for (const file of sourceFiles(resolve(root, promptRoot))) {
        expect(readFileSync(file, "utf8"), relative(root, file)).not.toMatch(heldoutPath);
      }
    }
  });
});
