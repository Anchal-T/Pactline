import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NAMEPLATE_SCHEMA, type ReceivingDeps, type ReceivingSnapshot } from "@pactline/agent-workers";
import { afterEach, beforeEach, expect, it } from "vitest";
import { optionalNameplateReader, registerVerifyReceiptTool } from "./verify-receipt.js";

// Sandbox fixture: a synthetic PO line and plate, no real equipment record.
const HASH = `sha256:${"b".repeat(64)}`;
const snapshot: ReceivingSnapshot = {
  po_line: { id: "pol-pump-001", quantity: 1, revision: 1 },
  approved_config: { id: "cfg-bg-e1510-125bc-950-1750", revision: 1, approved_revision: 1 },
  expected: {
    config_reference: { value: "cfg-bg-e1510-125bc-950-1750", source_ref: "po:1", required: false },
    voltage: { value: 208, source_ref: "po:1", required: true },
    phases: { value: 3, source_ref: "po:1", required: true },
    frequency: { value: 60, source_ref: "po:1", required: true },
  },
  sources: [{
    ref_id: "po:1", kind: "po", uri: "sandbox://po/pol-pump-001", title: "Sandbox PO line", retrieved_at: "2026-12-01T00:00:00Z",
    content_hash: HASH, locator: {}, excerpt: "pol-pump-001 208 V 3 ph 60 Hz", trust_tier: "synthetic",
  }],
};
const plate = "Configuration reference: cfg-bg-e1510-125bc-950-1750\nSerial: SBX-1\nVoltage: 208 V\nPhase: 3 ph\nFrequency: 60 Hz";
const reading = (value: string | number, excerpt: string, unit?: string) => ({ value, ...(unit === undefined ? {} : { unit }), excerpt });
const reader: NonNullable<ReceivingDeps["reader"]> = {
  schema: NAMEPLATE_SCHEMA,
  async invoke() {
    return {
      output: {
        legible: true, manufacturer: null, model: null, impeller_diameter: null, speed: null, motor_power: null,
        efficiency_class: null, rated_flow: null, rated_head: null,
        config_reference: reading("cfg-bg-e1510-125bc-950-1750", "Configuration reference: cfg-bg-e1510-125bc-950-1750"),
        serial: reading("SBX-1", "Serial: SBX-1"),
        voltage: reading(208, "Voltage: 208 V", "V"),
        phases: reading(3, "Phase: 3 ph", "ph"),
        frequency: reading(60, "Frequency: 60 Hz", "Hz"),
      },
      usage: { model: "sandbox-vision", tokens_in: 800, tokens_out: 100, usd: 0.001, ms: 30 },
    };
  },
};

const saved = process.env.OPENAI_API_KEY;
const savedLlm = process.env.LLM_API_KEY;
beforeEach(() => {
  // OPENAI_API_KEY is the fallback name; clear the standard one so each case controls the key.
  delete process.env.LLM_API_KEY;
});
afterEach(() => {
  if (saved === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = saved;
  if (savedLlm === undefined) delete process.env.LLM_API_KEY;
  else process.env.LLM_API_KEY = savedLlm;
});

it("registers a read-only receiving check that accepts a matching unit and abstains without a reader", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let withReader = true;
  registerVerifyReceiptTool(server, () => ({ load: async () => snapshot, reader: withReader ? reader : undefined }));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const name = "pactline_verify_receipt";
    expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({
      name, outputSchema: expect.objectContaining({ type: "object" }), annotations: expect.objectContaining({ readOnlyHint: true }),
    }));
    const args = {
      po_line_id: "pol-pump-001",
      units: [{ unit_id: "u1", photos: [{ evidence_ref: "photo-u1", uri: "sandbox://photos/u1.png", content_hash: HASH, captured_at: "2026-12-28T10:00:00Z", transcript: plate, trust_tier: "synthetic" }] }],
    };
    const accepted = await client.callTool({ name, arguments: args });
    expect(accepted.isError).not.toBe(true);
    expect(accepted.structuredContent).toMatchObject({
      status: "OK",
      result: { disposition_recommendation: "ACCEPT", quantity: { recommended_accepted_qty: 1, closure_blocked: false } },
    });
    expect((accepted.structuredContent as { model_usage: unknown[] }).model_usage).toHaveLength(3);

    withReader = false;
    const unread = await client.callTool({ name, arguments: args });
    expect(unread.structuredContent).toMatchObject({ status: "ABSTAINED", result: { disposition_recommendation: "HOLD", quantity: { recommended_accepted_qty: 0 } } });
  } finally {
    await client.close();
    await server.close();
  }
});

it("configures a vision reader bound to the nameplate schema only when an API key is set", () => {
  process.env.OPENAI_API_KEY = "test-key-not-used";
  expect(optionalNameplateReader()?.schema).toBe(NAMEPLATE_SCHEMA);
  delete process.env.OPENAI_API_KEY;
  expect(optionalNameplateReader()).toBeUndefined();
});
