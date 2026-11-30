// Pactline MCP Server — exposes procurement specialists to Amber
// Transport: stdio (default) or SSE
// All tools return structured JSON with confidence scores + source citations
// Never makes things up — UNKNOWN when evidence is missing
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerDeliveryRiskTool } from "./tools/index.js";

const server = new McpServer({
  name: "pactline",
  version: "0.1.0",
});

registerDeliveryRiskTool(server);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Pactline MCP server running on stdio");
