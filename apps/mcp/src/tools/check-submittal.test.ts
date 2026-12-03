import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { complianceEnvelopeSchema, type ComplianceDeps, type ComplianceSnapshot } from "@pactline/agent-workers";
import type { ProductConfigId, RequirementId, RequirementSetId, SourceRef } from "@pactline/domain";
import { expect, it, vi } from "vitest";
import { registerCheckSubmittalTool } from "./check-submittal.js";

const now = "2026-12-01T00:00:00.000Z";

function sampleSource(ref_id: string, kind: SourceRef["kind"], page: number, excerpt: string): SourceRef {
  return {
    ref_id,
    kind,
    uri: `sandbox://${ref_id}.pdf`,
    title: `${ref_id}.pdf`,
    retrieved_at: now,
    content_hash: `sha256:${createHash("sha256").update(excerpt).digest("hex")}`,
    locator: { page, bbox: [0.1, 0.1, 0.8, 0.2] },
    excerpt,
    trust_tier: "synthetic",
  };
}

const requirementsId = "reqset-pump-r2" as RequirementSetId;
const configId = "cfg-wire-test" as ProductConfigId;
const voltageId = "motor-voltage" as RequirementId;
const spec = sampleSource("specified-voltage", "spec_section", 2, "The pump motor shall support 208 V.");
const submittal = sampleSource("selected-motor", "submittal", 3, "Motor supply: 208 V.");
const snapshot: ComplianceSnapshot = {
  requirementSet: {
    id: requirementsId,
    revision: 2,
    requirements: [{
      id: voltageId,
      mandatory: true,
      kind: "NUMERIC",
      property: "voltage_v",
      unit: "V",
      comparison: { op: "EQ", value: 208 },
      source: { document: spec.uri, section: "Motor supply" },
    }],
  },
  configuration: {
    id: configId,
    manufacturer: "Sandbox Pumps",
    model: "Sandbox ES",
    impellerDiameterMm: 210,
    speedRpm: 1750,
    fluid: "water",
    attributes: { voltage_v: { value: 208, unit: "V", evidenceRef: submittal.ref_id } },
  },
  configRevision: 1,
  specSources: { [voltageId]: spec },
  submittalSources: { [submittal.ref_id]: submittal },
};

it("advertises the read-only compliance contract and returns a structured result over MCP", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test", version: "0.1.0" });
  const load = vi.fn<ComplianceDeps["load"]>().mockResolvedValue(null);
  registerCheckSubmittalTool(server, () => ({
    load,
    now: () => new Date(now),
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const { tools } = await client.listTools();
    expect(tools).toEqual([
      expect.objectContaining({
        name: "pactline_check_submittal",
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: expect.objectContaining({
          required: expect.arrayContaining(["requirement_set_id", "product_config_id"]),
          properties: expect.objectContaining({ evidence_refs: expect.any(Object) }),
        }),
        outputSchema: expect.objectContaining({
          properties: expect.objectContaining({ result: expect.any(Object), model_usage: expect.any(Object) }),
        }),
      }),
    ]);

    const input = { requirement_set_id: requirementsId, product_config_id: "unavailable-config" };
    const response = await client.callTool({ name: "pactline_check_submittal", arguments: input });
    expect(load).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledWith(expect.objectContaining(input));
    expect(response.isError).toBeFalsy();
    expect(response.content).toEqual([{ type: "text", text: JSON.stringify(response.structuredContent) }]);
    const envelope = complianceEnvelopeSchema.parse(response.structuredContent);
    expect(envelope.handoff).not.toBeNull();
    expect(envelope.model_usage).toEqual([]);

    const invalid = await client.callTool({
      name: "pactline_check_submittal",
      arguments: { requirement_set_id: input.requirement_set_id },
    });
    expect(invalid.isError).toBe(true);
    expect(load).toHaveBeenCalledOnce();

    load.mockResolvedValueOnce(snapshot);
    const citedResponse = await client.callTool({
      name: "pactline_check_submittal",
      arguments: { requirement_set_id: requirementsId, product_config_id: configId, evidence_refs: [submittal.ref_id] },
    });
    expect(citedResponse.isError).toBeFalsy();
    const cited = complianceEnvelopeSchema.parse(citedResponse.structuredContent);
    expect(cited.status).toBe("OK");
    expect(cited.result.checks).toEqual([expect.objectContaining({
      requirement_id: voltageId,
      verdict: "PASS",
      measured: 208,
      spec_ref: spec.ref_id,
      submittal_ref: submittal.ref_id,
    })]);
    expect(cited.evidence).toEqual(expect.arrayContaining([spec, submittal]));
  } finally {
    await client.close();
    await server.close();
  }
});
