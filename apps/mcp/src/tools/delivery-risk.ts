import { specialistEnvelopeShape, specialistResultSchema } from "@pactline/domain";
import { assessDeliveryRisk, DeliveryRiskInputSchema, DeliveryRiskResultSchema, loadDeliveryRiskSnapshot, type DeliveryRiskInput, type DeliveryRiskSnapshot } from "@pactline/agent-workers";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

type SnapshotLoader = (input: DeliveryRiskInput) => Promise<DeliveryRiskSnapshot | null>;

/** Register the deterministic, read-only delivery risk specialist on an MCP server. */
export function registerDeliveryRiskTool(
  server: McpServer,
  loadSnapshot: SnapshotLoader = loadDeliveryRiskSnapshot,
  now: () => Date = () => new Date(),
): void {
  const resultValidator = specialistResultSchema(DeliveryRiskResultSchema);
  // MCP SDK output registration accepts object shapes; keep cross-reference validation in our handler.
  const outputSchema = z.object(specialistEnvelopeShape(DeliveryRiskResultSchema)).strict();
  server.registerTool("pactline_assess_delivery_risk", {
    title: "Assess delivery risk",
    description: "Assess schedule impact for a PO line using the specified schedule revision and its active fulfillment links.",
    inputSchema: DeliveryRiskInputSchema,
    outputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async (rawInput) => {
    const input = DeliveryRiskInputSchema.parse(rawInput);
    try {
      const snapshot = await loadSnapshot(input);
      const structuredContent = resultValidator.parse(assessDeliveryRisk(input, snapshot, now));
      const citations = structuredContent.evidence.map((source) =>
        `[${source.ref_id}] ${source.uri}#${source.locator.json_path ?? source.locator.row ?? "source"}`,
      );
      return {
        structuredContent,
        content: [{ type: "text", text: `Delivery risk: ${structuredContent.status}\nPO line: ${input.po_line_id}\nLinked needs evaluated: ${structuredContent.result.needs.length}\nSources: ${citations.length ? citations.join("; ") : "No source rows available."}` }],
      };
    } catch {
      return { isError: true, content: [{ type: "text", text: "Delivery risk assessment failed while loading or validating its snapshot." }] };
    }
  });
}
