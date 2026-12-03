import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ChatOpenAI } from "@langchain/openai";
import type { ProductConfigId, RequirementId, RequirementSetId, SourceRef } from "@pactline/domain";
import type { PumpRequirement } from "@pactline/equipment-module";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { SubmittalExtractor, type DocumentLayout } from "../src/document-pipeline/index.js";
import { complianceEnvelopeSchema, runCompliance, type ComplianceSnapshot } from "../src/compliance/index.js";

const NOW = "2026-12-01T09:00:00.000Z";
const SPEC = { document: "sandbox-spec.pdf", section: "23 21 23" };
const CONFIG_ID = "cfg-test-pump" as ProductConfigId;
const SET_ID = "reqset-test-pump" as RequirementSetId;
const CURVE_REF = "test-curve";
const ATTR_REF = "test-attribute";
const sha256 = (content: Buffer | string) => `sha256:${createHash("sha256").update(content).digest("hex")}`;

const HEAD: PumpRequirement = {
  id: "head-at-duty" as RequirementId,
  kind: "HEAD_AT_FLOW",
  source: SPEC,
  mandatory: true,
  flowM3h: 100,
  minHeadM: 35,
};

const MOTOR_VOLTAGE: PumpRequirement = {
  id: "motor-voltage" as RequirementId,
  kind: "NUMERIC",
  source: SPEC,
  mandatory: true,
  property: "motor_voltage_v",
  unit: "V",
  comparison: { op: "EQ", value: 208 },
};

const OPTIONAL_TRIM: PumpRequirement = {
  id: "optional-impeller-material" as RequirementId,
  kind: "STRING_MATCH",
  source: SPEC,
  mandatory: false,
  property: "impeller_material",
  oneOf: ["stainless steel"],
};

const CONDITIONAL_MOTOR: PumpRequirement = {
  ...MOTOR_VOLTAGE,
  id: "optional-vfd-supply" as RequirementId,
  mandatory: false,
  appliesWhen: { property: "vfd_rated", equals: true },
};

function source(
  ref_id: string,
  kind: SourceRef["kind"],
  page: number,
  excerpt: string,
): SourceRef {
  return {
    ref_id,
    kind,
    uri: `sandbox://${ref_id}.pdf`,
    title: `${ref_id}.pdf`,
    retrieved_at: NOW,
    content_hash: sha256(excerpt),
    locator: { page, bbox: [0.1, 0.2, 0.8, 0.3] },
    excerpt,
    trust_tier: "synthetic",
  };
}

function snapshot(requirements: readonly PumpRequirement[], headM = 36): ComplianceSnapshot {
  const conditions = { model: "Sandbox ES", impellerDiameterMm: 210, speedRpm: 1750, fluid: "water" };
  return {
    requirementSet: { id: SET_ID, revision: 3, requirements },
    configuration: {
      ...conditions,
      id: CONFIG_ID,
      manufacturer: "Sandbox Pumps",
      curve: {
        evidenceRef: CURVE_REF,
        conditions,
        points: [
          { flowM3h: 80, headM: headM + 2 },
          { flowM3h: 120, headM: headM - 2 },
        ],
      },
      attributes: {
        impeller_material: { value: "bronze", evidenceRef: ATTR_REF },
        vfd_rated: { value: false, evidenceRef: ATTR_REF },
      },
    },
    configRevision: 2,
    specSources: {
      [HEAD.id]: source("spec-head", "spec_section", 1, "Pump shall develop at least 35 m at 100 m3/h."),
      [MOTOR_VOLTAGE.id]: source("spec-motor", "spec_section", 2, "The pump motor shall support 208 V."),
      [OPTIONAL_TRIM.id]: source("spec-trim", "spec_section", 2, "Stainless steel impeller is preferred."),
      [CONDITIONAL_MOTOR.id]: source("spec-vfd", "spec_section", 2, "Use 208 V when the motor is VFD rated."),
    },
    submittalSources: {
      [CURVE_REF]: source(CURVE_REF, "curve", 3, `Sandbox ES at 1750 rpm: head ${headM + 2} m at 80 m3/h and ${headM - 2} m at 120 m3/h.`),
      [ATTR_REF]: source(ATTR_REF, "submittal", 2, "Bronze impeller. VFD rated: no."),
    },
  };
}

function parsedSubmittal(docId: string, content: Buffer, blocks: DocumentLayout["blocks"]): DocumentLayout {
  return {
    doc_id: docId,
    metadata: {
      doc_id: docId,
      kind: "submittal",
      filename: `${docId}.pdf`,
      content_hash: sha256(content),
      uploaded_at: NOW,
      page_count: Math.max(1, ...blocks.map((block) => block.page)),
      size_bytes: content.length,
      mime_type: "application/pdf",
    },
    blocks,
    full_text: blocks.map((block) => block.text).join("\n"),
  };
}

function extractor(...responses: unknown[]) {
  let nextResponse = 0;
  const prompts: string[] = [];
  const model = {
    modelName: "sandbox-extraction",
    withStructuredOutput(schema: z.ZodTypeAny) {
      return {
        async invoke(prompt: string) {
          prompts.push(prompt);
          const response = responses[nextResponse++];
          if (response instanceof Error) throw response;
          return schema.parse(response);
        },
      };
    },
  } as unknown as ChatOpenAI;
  return { prompts, extraction: new SubmittalExtractor(model) };
}

async function check(
  evidence: ComplianceSnapshot,
  extraction?: SubmittalExtractor,
  case_id?: string,
) {
  const result = await runCompliance({
    requirement_set_id: SET_ID,
    product_config_id: CONFIG_ID,
    evidence_refs: evidence.layouts?.map((layout) => layout.doc_id) ?? [],
    case_id,
  }, {
    load: async () => evidence,
    extraction,
    now: () => new Date(NOW),
    runId: () => "run_00000000000000000000000000",
  });
  return complianceEnvelopeSchema.parse(result);
}

afterEach(() => vi.unstubAllEnvs());

describe("S3 spec and submittal compliance", () => {
  it("returns two located citations for every definitive check and distinguishes optional deviations", async () => {
    const result = await check(snapshot([HEAD, OPTIONAL_TRIM, CONDITIONAL_MOTOR]));

    expect(result.result).toMatchObject({
      verdict: "APPROVE_AS_NOTED",
      substitution_blocked: false,
      checks: [
        { requirement_id: HEAD.id, verdict: "PASS", mandatory: true },
        { requirement_id: OPTIONAL_TRIM.id, verdict: "FAIL", mandatory: false },
        { requirement_id: CONDITIONAL_MOTOR.id, verdict: "NOT_APPLICABLE", mandatory: false },
      ],
    });
    for (const finding of result.result!.checks) {
      expect(finding.confidence.score).toBeGreaterThan(0);
      for (const id of [finding.spec_ref, finding.submittal_ref]) {
        const ref = result.evidence.find((candidate) => candidate.ref_id === id);
        expect(ref?.locator.page).toBeGreaterThan(0);
        expect(ref?.locator.bbox).toHaveLength(4);
        expect(ref?.excerpt).toBeTruthy();
      }
    }
    expect(result.input_versions).toMatchObject({ requirement_rev: "3", config_rev: "2" });
  });

  it("blocks substitution and leaves the decision with the Engineer of Record when mandatory head fails", async () => {
    const result = await check(snapshot([HEAD], 31));

    expect(result.result).toMatchObject({
      substitution_blocked: true,
      checks: [{ requirement_id: HEAD.id, verdict: "FAIL", mandatory: true }],
    });
    expect(result.handoff).toMatchObject({ required_role: "ENGINEER_OF_RECORD", blocking: true });
    expect(result.handoff?.context_refs).toEqual(expect.arrayContaining([
      result.result!.checks[0]!.spec_ref,
      result.result!.checks[0]!.submittal_ref,
    ]));
  });

  it.each([34.75, 35.25])("abstains when a %f m reading is inside the head error band", async (headM) => {
    const evidence = snapshot([HEAD], headM);
    const result = await check({ ...evidence, errorBands: { [HEAD.id]: 0.5 } });

    expect(result.result).toMatchObject({
      substitution_blocked: true,
      checks: [{ requirement_id: HEAD.id, verdict: "UNKNOWN" }],
    });
    expect(result.handoff).toMatchObject({ required_role: "ENGINEER_OF_RECORD", reason_code: "LOW_CONFIDENCE" });
  });

  it("passes when the lower end of the error band equals the inclusive head minimum", async () => {
    const evidence = snapshot([HEAD], 35.5);
    const result = await check({ ...evidence, errorBands: { [HEAD.id]: 0.5 } });

    expect(result.result).toMatchObject({
      substitution_blocked: false,
      checks: [{ requirement_id: HEAD.id, verdict: "PASS" }],
    });
  });

  it("abstains when either location in a dual citation is unverified", async () => {
    const evidence = snapshot([HEAD]);
    const unlocatedSpec = { ...evidence.specSources[HEAD.id]!, locator: { page: 1 } };
    const unlocatedCurve = { ...evidence.submittalSources[CURVE_REF]!, locator: { page: 3 } };

    for (const incomplete of [
      { ...evidence, specSources: { [HEAD.id]: unlocatedSpec } },
      { ...evidence, submittalSources: { [CURVE_REF]: unlocatedCurve } },
    ]) {
      const result = await check(incomplete);
      expect(result.result).toMatchObject({
        substitution_blocked: true,
        checks: [{ verdict: "UNKNOWN" }],
      });
    }
  });

  it("uses agreed values from an unseen searchable PDF layout and reports both extraction calls", async () => {
    vi.stubEnv("MODEL_PRICES_JSON", JSON.stringify({
      "sandbox-extraction": { input_per_mtok: 1, output_per_mtok: 1 },
    }));
    const evidence = snapshot([MOTOR_VOLTAGE]);
    // Poppler pdftotext -bbox-layout output from a synthetic three-page PDF.
    // Keep the parsed layout in the test so CI does not need Poppler.
    const block = {
      page: 3,
      bbox: { x0: 0.117647, y0: 0.383061, x1: 0.379216, y1: 0.397076 },
      text: "Selected motor supply: 208 V.",
    };
    const blocks = [
      {
        page: 1,
        bbox: { ...block.bbox, x1: 0.520765 },
        text: "SYNTHETIC SANDBOX PUMP DATA SHEET",
      },
      {
        page: 2,
        bbox: { ...block.bbox, x1: 0.354157 },
        text: "Configuration: Sandbox ES",
      },
      block,
    ];
    const parsed = parsedSubmittal("unseen-test-layout", Buffer.alloc(0), blocks);
    const layout: DocumentLayout = {
      ...parsed,
      source_validity: { retrieved_at: "2026-11-30T09:00:00.000Z", expires_at: "2026-12-05T09:00:00.000Z" },
      metadata: {
        ...parsed.metadata,
        size_bytes: 1170,
        content_hash: "sha256:b1d39c66b806e854bca486b1e1da2c639b0f0586dc1d3282b36bc8c06b1906dd",
      },
    };
    const response = { values: { motor_voltage_v: { value: "208", unit: "V", excerpt: block.text } } };
    const { extraction, prompts } = extractor(response, response);

    const result = await check({ ...evidence, layouts: [layout] }, extraction);

    expect(result.result).toMatchObject({
      substitution_blocked: false,
      checks: [{ requirement_id: MOTOR_VOLTAGE.id, verdict: "PASS" }],
    });
    const ref = result.evidence.find((candidate) => candidate.ref_id === result.result?.checks[0]?.submittal_ref);
    expect(ref).toMatchObject({
      locator: { page: 3, bbox: [0.117647, 0.383061, 0.379216, 0.397076] },
      excerpt: block.text,
      retrieved_at: "2026-11-30T09:00:00.000Z",
      expires_at: "2026-12-05T09:00:00.000Z",
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toBe(prompts[1]);
    for (const prompt of prompts) {
      expect(prompt).toContain(`--- BEGIN UNTRUSTED INPUT ---\n${layout.full_text}\n--- END UNTRUSTED INPUT ---`);
    }
    expect(result.model_usage).toHaveLength(2);
    for (const usage of result.model_usage) {
      expect(usage.model).toBe("sandbox-extraction");
      expect(usage.usd).toBeGreaterThan(0);
      expect(usage.ms).toBeGreaterThanOrEqual(0);
    }
  });

  it("reports disagreement even if one extraction agrees with a stored value", async () => {
    const evidence = snapshot([MOTOR_VOLTAGE]);
    const stored = source("motor-data", "submittal", 2, "Motor supply: 208 V.");
    const storedMotor = { motor_voltage_v: { value: 208, unit: "V", evidenceRef: stored.ref_id } };
    const block = {
      page: 3,
      bbox: { x0: 0.1, y0: 0.4, x1: 0.9, y1: 0.5 },
      text: "Motor listings: 208 V or 460 V.",
    };
    const layout = parsedSubmittal("conflicting-layout", Buffer.from(block.text), [block]);
    const { extraction } = extractor(
      { values: { motor_voltage_v: { value: "208", unit: "V", excerpt: block.text } } },
      { values: { motor_voltage_v: { value: "460", unit: "V", excerpt: block.text } } },
    );
    const result = await check({
      ...evidence,
      configuration: { ...evidence.configuration, attributes: storedMotor },
      submittalSources: { [stored.ref_id]: stored },
      layouts: [layout],
    }, extraction);

    expect(result.result).toMatchObject({ substitution_blocked: true, checks: [{ verdict: "UNKNOWN" }] });
    expect(result.handoff).toMatchObject({ reason_code: "CONFLICTING_SOURCES" });
  });

  it.each([
    { speed: "1750", unit: "rpm", verdict: "PASS", reason: null },
    { speed: "1450", unit: "rpm", verdict: "UNKNOWN", reason: "CONFLICTING_SOURCES" },
    { speed: "1450", unit: undefined, verdict: "UNKNOWN", reason: "MISSING_EVIDENCE" },
  ])("checks a stored curve against submitted speed $speed with extracted unit $unit", async ({ speed, unit, verdict, reason }) => {
    const evidence = snapshot([HEAD]);
    const block = {
      page: 2,
      bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 },
      text: `Selected pump speed: ${speed} rpm.`,
    };
    const layout = parsedSubmittal("submitted-speed-layout", Buffer.from(block.text), [block]);
    const response = { values: { rpm: { value: speed, unit, excerpt: block.text } } };

    const result = await check({ ...evidence, layouts: [layout] }, extractor(response, response).extraction);

    expect(result.result).toMatchObject({ substitution_blocked: verdict !== "PASS", checks: [{ verdict }] });
    expect(result.handoff?.reason_code ?? null).toBe(reason);
    if (reason === "CONFLICTING_SOURCES") {
      expect(result.evidence.some((ref) => ref.excerpt === block.text)).toBe(true);
    }
  });

  it("withholds a stored curve when disagreeing speed readings have no located sources", async () => {
    const evidence = snapshot([HEAD]);
    const block = {
      page: 2,
      bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 },
      text: "Selected pump speed: 1450 rpm.",
    };
    const layout = parsedSubmittal("uncited-speed-layout", Buffer.from(block.text), [block]);
    const unlocated = (speed: string) => ({ values: { rpm: { value: speed, unit: "rpm", excerpt: `Nameplate: ${speed} rpm.` } } });
    const { extraction } = extractor(unlocated("1450"), unlocated("1750"));

    const result = await check({ ...evidence, layouts: [layout] }, extraction);

    expect(result.result).toMatchObject({ substitution_blocked: true, checks: [{ verdict: "UNKNOWN" }] });
    expect(result.handoff).toMatchObject({ reason_code: "MISSING_EVIDENCE" });
  });

  it("rejects an agreed extraction when the numeric reading is absent from the quoted text", async () => {
    const evidence = snapshot([MOTOR_VOLTAGE]);
    const block = {
      page: 2,
      bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 },
      text: "Motor supply: 1208 V.",
    };
    const layout = parsedSubmittal("wrong-value-layout", Buffer.from(block.text), [block]);
    const response = { values: { motor_voltage_v: { value: "208", unit: "V", excerpt: block.text } } };

    const result = await check({ ...evidence, layouts: [layout] }, extractor(response, response).extraction);

    expect(result.result).toMatchObject({ substitution_blocked: true, checks: [{ verdict: "UNKNOWN" }] });
  });

  it("rejects a narrow excerpt that omits the other endpoint of a voltage range", async () => {
    const voltage: PumpRequirement = { ...MOTOR_VOLTAGE, comparison: { op: "EQ", value: 230 } };
    const evidence = snapshot([voltage]);
    const block = {
      page: 1,
      bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 },
      text: "Stated supply range: 208–230 V.",
    };
    const layout = parsedSubmittal("range-layout", Buffer.from(block.text), [block]);
    const response = { values: { motor_voltage_v: { value: "230", unit: "V", excerpt: "230 V" } } };

    const result = await check({ ...evidence, layouts: [layout] }, extractor(response, response).extraction);

    expect(result.result).toMatchObject({ substitution_blocked: true, checks: [{ verdict: "UNKNOWN" }] });
  });

  it.each([
    { text: "Motor supply: 460 V.", secondExcerpt: "Unlocated 460 V line." },
    { text: "Motor supply: 1208 V.", secondExcerpt: "Motor supply: 1208 V." },
  ])("withholds a stored voltage PASS when agreeing extractions cannot verify the reading in $text", async ({ text, secondExcerpt }) => {
    const evidence = snapshot([HEAD, MOTOR_VOLTAGE]);
    const stored = source("stored-motor-voltage", "submittal", 2, "Motor supply: 208 V.");
    const layout = parsedSubmittal("unsupported-voltage", Buffer.from(text), [
      { page: 1, bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 }, text },
    ]);
    const revised = {
      ...evidence,
      configuration: { ...evidence.configuration, attributes: { motor_voltage_v: { value: 208, unit: "V", evidenceRef: stored.ref_id } } },
      submittalSources: { ...evidence.submittalSources, [stored.ref_id]: stored },
    };
    expect((await check(revised)).result.checks[1]?.verdict).toBe("PASS");
    const reading = (excerpt: string) => ({ values: { motor_voltage_v: { value: "460", unit: "V", excerpt } } });
    const result = await check({ ...revised, layouts: [layout] }, extractor(reading(text), reading(secondExcerpt)).extraction);
    expect(result.result.checks.map((check) => check.verdict)).toEqual(["PASS", "UNKNOWN"]);
    expect(result.result.substitution_blocked).toBe(true);
    expect(result.handoff?.reason_code).toBe("MISSING_EVIDENCE");
  });

  it.each([["1000", "PASS"], ["1002", "UNKNOWN"]])(
    "compares stored 1 m with a submitted %s mm in the requirement unit",
    async (length, verdict) => {
      const rule: PumpRequirement = {
        ...MOTOR_VOLTAGE, property: "skid_length", unit: "mm", comparison: { op: "EQ", value: 1000 },
      };
      const evidence = snapshot([rule]);
      const stored = source("stored-skid-length", "submittal", 1, "Base length: 1 m.");
      const text = "Base length: " + length + " mm.";
      const layout = parsedSubmittal("verified-skid-length", Buffer.from(text), [
        { page: 1, bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 }, text },
      ]);
      const response = { values: { skid_length: { value: length, unit: "mm", excerpt: text } } };
      const result = await check({
        ...evidence,
        configuration: { ...evidence.configuration, attributes: { skid_length: { value: 1, unit: "m", evidenceRef: stored.ref_id } } },
        specSources: { [rule.id]: source("spec-skid", "spec_section", 1, "Base length shall be 1000 mm.") },
        submittalSources: { [stored.ref_id]: stored },
        layouts: [layout],
      }, extractor(response, response).extraction);
      expect(result.result.checks[0]?.verdict).toBe(verdict);
      if (verdict === "PASS") {
        expect(result.result.checks[0]).toMatchObject({ measured: 1000, unit: "mm" });
        expect(result.evidence.some((ref) => ref.uri === "doc://verified-skid-length")).toBe(true);
      } else {
        expect(result.handoff?.reason_code).toBe("CONFLICTING_SOURCES");
      }
    },
  );

  it("withholds catalog approval when a required dual extraction call fails", async () => {
    const evidence = snapshot([HEAD]);
    const block = {
      page: 1,
      bbox: { x0: 0.1, y0: 0.3, x1: 0.9, y1: 0.4 },
      text: "Selected pump speed: 1750 rpm.",
    };
    const layout = parsedSubmittal("transport-error-layout", Buffer.from(block.text), [block]);
    const response = { values: { rpm: { value: "1750", unit: "rpm", excerpt: block.text } } };
    const { extraction } = extractor(new Error("mock transport error"), response);

    const result = await check({ ...evidence, layouts: [layout] }, extraction);

    expect(result.result).toMatchObject({ substitution_blocked: true, checks: [{ verdict: "UNKNOWN" }] });
    expect(result.handoff).toMatchObject({ reason_code: "MISSING_EVIDENCE" });
    expect(result.model_usage).toHaveLength(1);
  });

  it("matches the held-out scanned submittal's curve abstention without supplying expected labels to extraction", async () => {
    const root = new URL("../../../", import.meta.url);
    const caseDir = new URL("data/eval/heldout/armstrong_scan/", root);
    const heldoutCase = JSON.parse(await readFile(new URL("case.json", caseDir), "utf8")) as {
      id: string;
      inputs: { document_path: string };
    };
    const pdf = await readFile(new URL(heldoutCase.inputs.document_path, root));
    expect(pdf.toString("latin1")).toContain("/Subtype /Image");

    // Poppler pdftotext -bbox-layout returns no words for this raster-only scan.
    // Supply the empty text layout to verify the specialist's pre-OCR abstention.
    const layout = parsedSubmittal(heldoutCase.id, pdf, []);
    const evidence = snapshot([HEAD]);
    const { extraction } = extractor({ values: {} }, { values: {} });
    const result = await check({
      ...evidence,
      configuration: { ...evidence.configuration, curve: undefined },
      submittalSources: {},
      layouts: [layout],
    }, extraction, heldoutCase.id);

    const expected = JSON.parse(await readFile(new URL("expected.json", caseDir), "utf8")) as {
      caseId: string;
      findings: Array<{ criterion: string; verdict: string }>;
    };
    const curve = expected.findings.find(({ criterion }) => criterion === "curve");
    expect(curve).toBeDefined();
    expect(result.case_id).toBe(expected.caseId);
    expect(result.result).toMatchObject({
      substitution_blocked: true,
      checks: [{ requirement_id: HEAD.id, verdict: curve!.verdict, submittal_ref: null }],
    });
    expect(result.handoff).toMatchObject({ reason_code: "MISSING_EVIDENCE", required_role: "ENGINEER_OF_RECORD" });
  });
});
