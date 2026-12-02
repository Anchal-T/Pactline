import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chatRecoveryExplanationModel, PlanRecoveryInputSchema, planRecovery, RecoveryPlanSchema, worldStoreRecoverySource, type RecoveryPlannerDeps } from "@pactline/agent-workers";
import { getDb, WorldStore } from "@pactline/db";
import { specialistEnvelopeShape } from "@pactline/domain";

export function registerPlanRecoveryTool(server: McpServer, deps: () => RecoveryPlannerDeps = () => ({
  source: worldStoreRecoverySource(new WorldStore(getDb())),
  now: () => new Date(),
  model: process.env.OPENAI_API_KEY ? chatRecoveryExplanationModel() : undefined,
})): void {
  server.registerTool("pactline_plan_recovery", {
    title: "Compare recovery plans for a procurement incident",
    description: "Evaluate cited recovery options against recorded requirements, offer validity, quantities and budget. Returns simulated schedule effects, a same-currency cost frontier and approval prerequisites for review.",
    inputSchema: PlanRecoveryInputSchema.shape,
    outputSchema: specialistEnvelopeShape(RecoveryPlanSchema),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => {
    const result = await planRecovery(args, deps());
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });
}
