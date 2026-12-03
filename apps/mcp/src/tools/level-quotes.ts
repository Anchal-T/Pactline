import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LevelQuotesInputSchema, QuoteLevelingResultSchema, chatQuoteLevelingModel, levelQuotes } from "@pactline/agent-workers";
import { specialistEnvelopeShape } from "@pactline/domain";
import { quoteLevelingSource } from "./quote-leveling-source.js";

export function registerLevelQuotesTool(server: McpServer, source = quoteLevelingSource(process.env.PACTLINE_QUOTE_LEVELING_CATALOG), now = () => new Date()): void {
  server.registerTool("pactline_level_quotes", {
    title: "Compare pump-package quotes on a common scope",
    description: "Compare registered quote PDFs using a common requirement scope. Returns cited inclusions and exclusions, documented cost allowances, landed estimates by currency, and draft RFIs for review.",
    inputSchema: LevelQuotesInputSchema.shape,
    outputSchema: specialistEnvelopeShape(QuoteLevelingResultSchema),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => {
    const result = await levelQuotes(args, { source, now, model: process.env.OPENAI_API_KEY ? chatQuoteLevelingModel() : undefined });
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });
}
