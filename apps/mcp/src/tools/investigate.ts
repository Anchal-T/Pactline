// pactline_investigate — S2 Investigation specialist over MCP. Read-only: loads commitments, never writes.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { specialistEnvelopeShape } from "@pactline/domain";
import {
  InvestigateInputSchema,
  InvestigationResultSchema,
  chatExtractionModel,
  investigate,
  type InvestigateDeps,
} from "@pactline/agent-workers";

export function registerInvestigateTool(server: McpServer, deps: () => InvestigateDeps): void {
  server.registerTool(
    "pactline_investigate",
    {
      title: "Investigate a late PO line",
      description:
        "Why is it late, what do we actually know, what's missing? Reconciles the PO line's vendor commitment history " +
        "(bi-temporal: when the vendor said it vs. when we learned it), flags stale, out-of-order and conflicting updates, " +
        "computes the vendor's promise-vs-actual slip ratio, and cites possible delay causes stated in optional vendor emails. " +
        "Hypotheses are labelled and never above PROBABLE; read-only.",
      inputSchema: InvestigateInputSchema.shape,
      outputSchema: specialistEnvelopeShape(InvestigationResultSchema),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const envelope = await investigate(args, deps());
      return {
        content: [{ type: "text", text: JSON.stringify(envelope) }],
        structuredContent: envelope as unknown as Record<string, unknown>,
      };
    },
  );
}

/** The extraction model when an API key is configured; otherwise emails are reported as unread, never guessed. */
export function optionalExtractionModel(): InvestigateDeps["model"] {
  return process.env.OPENAI_API_KEY ? chatExtractionModel() : undefined;
}
