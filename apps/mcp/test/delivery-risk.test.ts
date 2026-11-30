import assert from "node:assert/strict";
import { test } from "node:test";
import { asId, type ActivityId, type MaterialNeedId } from "@pactline/domain";
import type { DeliveryRiskInput, DeliveryRiskSnapshot } from "@pactline/agent-workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerDeliveryRiskTool } from "../src/tools/delivery-risk.js";

const fixedNow = () => new Date("2027-01-04T09:00:00.000Z");
const input: DeliveryRiskInput = { po_line_id: "po-line-1", schedule_rev: "sched-7", revised_forecast_date: "2027-01-05" };
const snapshot: DeliveryRiskSnapshot = {
  network: {
    startDate: "2027-01-04",
    calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"], holidays: [] },
    activities: [{ id: asId<ActivityId>("install"), durationWorkdays: 2 }],
    dependencies: [],
  },
  poLineVersion: 4,
  needs: [{ id: asId<MaterialNeedId>("need-1"), activityId: asId<ActivityId>("install"), requiredUsableDate: "2027-01-12", readinessBufferDays: 1 }],
  evidence: [], forecastArrivalDate: "2027-01-05", projectTargetDate: "2027-01-12",
};

async function connectedTool(loadSnapshot: (input: DeliveryRiskInput) => Promise<DeliveryRiskSnapshot | null>) {
  const server = new McpServer({ name: "pactline-test", version: "1.0.0" });
  registerDeliveryRiskTool(server, loadSnapshot, fixedNow);
  const client = new Client({ name: "pactline-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

test("registers a read-only, structured delivery-risk tool and returns a schema-valid assessment", async () => {
  const observed: DeliveryRiskInput[] = [];
  const { client, server } = await connectedTool(async (received) => {
    observed.push(received);
    return structuredClone(snapshot);
  });
  try {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "pactline_assess_delivery_risk");
    assert.ok(tool, "tool must be discoverable through MCP listTools");
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    assert.equal(tool.annotations?.openWorldHint, false);
    assert.ok(tool.inputSchema.properties && "po_line_id" in tool.inputSchema.properties);
    assert.ok(tool.outputSchema, "tool should publish a structured result schema");

    const response = await client.callTool({ name: tool.name, arguments: input });
    assert.ok(response.structuredContent, "successful tool call should include structuredContent");
    const envelope = response.structuredContent as { status: string; specialist: string; model_usage: unknown[]; result: { forecast_arrival_date: string; needs: { forecast_usable_date: string }[] } };
    assert.equal(envelope.specialist, "delivery_risk");
    assert.equal(envelope.status, "OK");
    assert.equal(envelope.result.forecast_arrival_date, "2027-01-05");
    assert.equal(envelope.result.needs[0]?.forecast_usable_date, "2027-01-06");
    assert.deepEqual(envelope.model_usage, []);
    assert.deepEqual(observed, [input]);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("registered handler returns a typed abstention when the snapshot loader has no data", async () => {
  const { client, server } = await connectedTool(async () => null);
  try {
    const response = await client.callTool({ name: "pactline_assess_delivery_risk", arguments: input });
    assert.ok(response.structuredContent);
    const envelope = response.structuredContent as { status: string; handoff: unknown; result: { needs: unknown[] } };
    assert.equal(envelope.status, "ABSTAINED");
    assert.equal(envelope.handoff, null);
    assert.deepEqual(envelope.result.needs, []);
    assert.equal(response.isError, undefined);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
