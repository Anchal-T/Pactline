import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it } from "vitest";
import { registerPrequalifyVendorTool, vendorPrequalificationDeps } from "./prequalify-vendor.js";

it("registers a read-only MCP scorecard and abstains when the registry cache is empty", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerPrequalifyVendorTool(server, vendorPrequalificationDeps(undefined));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const name = "pactline_prequalify_vendor";
    expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({ name, outputSchema: expect.objectContaining({ type: "object" }), annotations: expect.objectContaining({ readOnlyHint: true }) }));
    const response = await client.callTool({ name, arguments: { vendor: { name: "Sandbox Pump Supply" }, jurisdiction: "IN", scope: "supply" } });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ status: "NEEDS_HUMAN", result: { overall: "UNKNOWN", match_confidence: 0 } });
  } finally {
    await client.close();
    await server.close();
  }
});
