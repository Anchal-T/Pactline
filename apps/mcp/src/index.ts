// Pactline MCP Server — exposes procurement specialists to Amber
// Transport: stdio (default) or SSE
// All tools return structured JSON with confidence scores + source citations
// Never makes things up — UNKNOWN when evidence is missing
import { registerPlanRecoveryTool } from "./tools/plan-recovery.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWorldStoreComplianceLoader, loadLeadTimeData, worldStoreInvestigationSource } from "@pactline/agent-workers";
import { EngineeringRepo, ProcurementRepo, getDb } from "@pactline/db";
import {
  optionalExtractionModel,
  optionalQuoteModel,
  optionalSubmittalExtractor,
  registerCheckSubmittalTool,
  registerDeliveryRiskTool,
  registerForecastLeadTimeTool,
  registerInvestigateTool,
} from "./tools/index.js";
import { registerFindEquivalentsTool } from "./tools/find-equivalents.js";
import { registerLevelQuotesTool } from "./tools/level-quotes.js";
import { registerPrequalifyVendorTool, vendorPrequalificationDeps } from "./tools/prequalify-vendor.js";
import { createWorldStoreReceivingLoader, postgresConfigApprovalReader } from "@pactline/agent-workers";
import { optionalNameplateReader, registerVerifyReceiptTool } from "./tools/verify-receipt.js";

const server = new McpServer({
  name: "pactline",
  version: "0.1.0",
});

const worldStore = () => worldStoreInvestigationSource(new ProcurementRepo(getDb()));
const leadTimeData = loadLeadTimeData();
const loadCompliance = createWorldStoreComplianceLoader(() => new EngineeringRepo(getDb()));

registerCheckSubmittalTool(server, () => ({ load: loadCompliance, extraction: optionalSubmittalExtractor() }));
registerDeliveryRiskTool(server);
registerFindEquivalentsTool(server);
registerLevelQuotesTool(server);
registerInvestigateTool(server, () => ({ source: worldStore(), now: () => new Date(), model: optionalExtractionModel() }));
registerForecastLeadTimeTool(server, () => ({
  data: leadTimeData,
  // Connects only when a po_line_id asks for vendor history.
  history: { listVendorDeliveries: (poLineId) => worldStore().listVendorDeliveries(poLineId) },
  now: () => new Date(),
  model: optionalQuoteModel(),
}));
registerPrequalifyVendorTool(server, vendorPrequalificationDeps(process.env.PACTLINE_VENDOR_REGISTRY_CACHE));

// Tools still to be registered (each calls into @pactline/incident-runtime):
// server.tool("analyze_schedule_impact",   ...)
// server.tool("get_incident_status",       ...)
// server.tool("submit_approval",           ...)

registerPlanRecoveryTool(server);
registerVerifyReceiptTool(server, () => ({
  load: createWorldStoreReceivingLoader(
    () => new ProcurementRepo(getDb()),
    () => new EngineeringRepo(getDb()),
    () => postgresConfigApprovalReader(getDb()),
  ),
  reader: optionalNameplateReader(),
}));
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Pactline MCP server running on stdio");
