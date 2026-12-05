import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InvestigationEnvelopeSchema } from "@pactline/agent-workers";
import { expect, it } from "vitest";
import { registerInvestigateTool } from "./investigate.js";

it("reports a vendor's stated cause as a cited hypothesis even before a new date is available", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const excerpt = "The shipment is on hold while our lab repeats the hydrostatic pressure test.";
  const uri = "sandbox://email/held-for-retest";
  registerInvestigateTool(server, () => ({
    now: () => new Date("2026-12-02T10:00:00Z"),
    source: { listCommitments: async () => [], listVendorDeliveries: async () => [] },
    model: {
      async invoke() {
        return {
          output: { ship_date: null, po_ref: "PO-1482", reason_code: "QUALITY_HOLD", reason_excerpt: excerpt },
          usage: { model: "fixture", tokens_in: 100, tokens_out: 20, usd: 0, ms: 1 },
        };
      },
    },
  }));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const response = await client.callTool({
      name: "pactline_investigate",
      arguments: {
        po_line_id: "line-1482",
        vendor_emails: [{
          text: `Subject: PO-1482\n${"Thank you for your patience. ".repeat(14)}\n${excerpt}`,
          evidence_ref: uri,
        }],
      },
    });
    const envelope = InvestigationEnvelopeSchema.parse(response.structuredContent);
    const reason = envelope.result.hypotheses.find((hypothesis) => hypothesis.statement.includes("quality hold"));
    expect(reason).toMatchObject({ label: "POSSIBLE", confidence: "POSSIBLE", supporting_refs: ["email.1.reason"] });
    expect(envelope.evidence).toContainEqual(expect.objectContaining({
      ref_id: "email.1.reason", uri, excerpt, trust_tier: "vendor_claim",
    }));
    expect(envelope.result.next_questions).toContainEqual({
      to_role: "PROCUREMENT_MANAGER",
      question: expect.stringContaining("quality hold"),
    });
    expect(envelope.result.confirmed_facts).toEqual([]);
    expect(envelope.assertions).toEqual([]);
    expect(envelope.next_suggested).toEqual([]);
  } finally {
    await client.close();
    await server.close();
  }
});
