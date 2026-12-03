import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EquivalentsResultSchema } from "@pactline/agent-workers";
import { specialistResultSchema } from "@pactline/domain";
import { expect, it, vi } from "vitest";
import { registerFindEquivalentsTool } from "./find-equivalents.js";

it("exposes a read-only catalog search and withholds a match when approved requirements are missing", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const now = new Date("2026-12-01T10:00:00Z");
  const load = vi.fn(async () => null);
  registerFindEquivalentsTool(server, () => ({ source: { load }, now: () => now }));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const name = "pactline_find_equivalents";
    const arguments_ = { project_id: "proj-test", requirement_set_id: "missing", quantity: 2, need_by: "2026-12-30" };
    expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({
      name, annotations: expect.objectContaining({ readOnlyHint: true, openWorldHint: false }),
      outputSchema: expect.objectContaining({ type: "object" }),
    }));
    const response = await client.callTool({ name, arguments: arguments_ });
    expect(load).toHaveBeenCalledWith(expect.objectContaining(arguments_), now);
    const result = specialistResultSchema(EquivalentsResultSchema).parse(response.structuredContent);
    expect(result.result.candidates).toEqual([]);
    expect(result.handoff?.reason_code).toBe("MISSING_EVIDENCE");
    expect(result.model_usage).toEqual([]);
  } finally {
    await client.close();
    await server.close();
  }
});
