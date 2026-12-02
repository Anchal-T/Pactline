// pactline_verify_receipt — S9 Receiving Verification over MCP. Read-only: recommends a disposition, records nothing.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ReceivingInputSchema,
  ReceivingResultSchema,
  chatNameplateReader,
  verifyReceipt,
  type ReceivingDeps,
} from "@pactline/agent-workers";
import { specialistEnvelopeShape } from "@pactline/domain";

export function registerVerifyReceiptTool(server: McpServer, deps: () => ReceivingDeps): void {
  server.registerTool(
    "pactline_verify_receipt",
    {
      title: "Verify delivered pumps against the PO line and approved configuration",
      description:
        "Is the pump that arrived the one we ordered and approved? Reads each unit's nameplate photos three times as " +
        "untrusted data, keeps only fields every reading agreed on, and compares them field by field with the PO line " +
        "and approved configuration. Returns MATCH / MISMATCH / UNKNOWN per field, ACCEPT / HOLD / REJECT per unit, " +
        "and the accepted quantity it can support. Unreadable fields are UNKNOWN, never a match. Read-only.",
      inputSchema: ReceivingInputSchema.shape,
      outputSchema: specialistEnvelopeShape(ReceivingResultSchema),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const envelope = await verifyReceipt(args, deps());
      return {
        content: [{ type: "text", text: JSON.stringify(envelope) }],
        structuredContent: envelope as unknown as Record<string, unknown>,
      };
    },
  );
}

/** The vision reader when an API key is configured; otherwise photos are reported unread, never guessed. */
export function optionalNameplateReader(): ReceivingDeps["reader"] {
  return process.env.OPENAI_API_KEY ? chatNameplateReader() : undefined;
}
