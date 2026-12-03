import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  EquivalentsResultSchema,
  FindEquivalentsInputSchema,
  findEquivalents,
  worldStoreDiscoverySource,
  type FindEquivalentsDeps,
} from "@pactline/agent-workers";
import { getDb, WorldStore } from "@pactline/db";
import { specialistEnvelopeShape } from "@pactline/domain";

export function registerFindEquivalentsTool(server: McpServer, deps: () => FindEquivalentsDeps = () => ({
  source: worldStoreDiscoverySource(new WorldStore(getDb())),
  now: () => new Date(),
})): void {
  server.registerTool("pactline_find_equivalents", {
    title: "Find equivalent pumps in the curated catalog",
    description: "Re-check recorded pump configurations against an approved requirement set and the requested duty and constraints. "
      + "Reports cited fit, recorded offers, and affinity estimates for engineering review.",
    inputSchema: FindEquivalentsInputSchema,
    outputSchema: specialistEnvelopeShape(EquivalentsResultSchema),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (input) => {
    const result = await findEquivalents(input, deps());
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });
}
