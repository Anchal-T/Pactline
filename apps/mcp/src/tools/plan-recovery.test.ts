import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RecoveryPlanSchema } from "@pactline/agent-workers";
import { specialistResultSchema } from "@pactline/domain";
import { expect, it } from "vitest";
import { registerPlanRecoveryTool } from "./plan-recovery.js";

it("exposes a read-only recovery envelope and requests review for an unknown incident", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerPlanRecoveryTool(server, () => ({
    now: () => new Date("2026-12-01T10:00:00Z"),
    source: { getContext: async () => null, getOffer: async () => null, getScenario: async () => null },
  }));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const name = "pactline_plan_recovery";
    expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({
      name, outputSchema: expect.objectContaining({ type: "object" }),
      annotations: expect.objectContaining({ readOnlyHint: true }),
    }));
    const response = await client.callTool({ name, arguments: { incident_id: "INC-UNKNOWN" } });
    const result = specialistResultSchema(RecoveryPlanSchema).parse(response.structuredContent);
    expect(result.status).toBe("NEEDS_HUMAN");
    expect(result.result).toMatchObject({ baseline: null, recommended: null, frontier: [] });
    expect(result.handoff?.reason_code).toBe("MISSING_EVIDENCE");
  } finally {
    await client.close();
    await server.close();
  }
});
