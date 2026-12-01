import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  SubmittalExtractor,
  complianceInputSchema,
  complianceResultSchema,
  createChatModel,
  loadModelConfig,
  runCompliance,
  type ComplianceDeps,
} from "@pactline/agent-workers";
import { specialistEnvelopeShape } from "@pactline/domain";

export function registerCheckSubmittalTool(server: McpServer, deps: () => ComplianceDeps): void {
  server.registerTool(
    "pactline_check_submittal",
    {
      title: "Check a pump submittal against the approved specification",
      description:
        "Compare an approved requirement set revision and an exact pump configuration by ID. " +
        "Supply linked evidence IDs to read parsed submittals. Reports deterministic checks, citations to both documents " +
        "where available, missing or conflicting evidence, and an engineering recommendation. Read-only.",
      inputSchema: complianceInputSchema,
      outputSchema: specialistEnvelopeShape(complianceResultSchema),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      const envelope = await runCompliance(input, deps());
      return {
        content: [{ type: "text", text: JSON.stringify(envelope) }],
        structuredContent: envelope,
      };
    },
  );
}

export function optionalSubmittalExtractor(): ComplianceDeps["extraction"] {
  return process.env.OPENAI_API_KEY ? new SubmittalExtractor(createChatModel(loadModelConfig().extraction)) : undefined;
}
