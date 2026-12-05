// Builds the Pactline MCP server with every tool registered. Shared by the stdio and Streamable HTTP entry points.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createWorldStoreComplianceLoader, createWorldStoreReceivingLoader, loadLeadTimeData, postgresConfigApprovalReader, worldStoreInvestigationSource } from "@pactline/agent-workers";
import { EngineeringRepo, ProcurementRepo, getDb } from "@pactline/db";
import { registerPlanRecoveryTool } from "./tools/plan-recovery.js";
import {
  optionalExtractionModel,
  optionalQuoteModel,
  optionalSubmittalExtractor,
  registerCheckSubmittalTool,
  registerDeliveryRiskTool,
  registerForecastLeadTimeTool,
  registerInvestigateTool,
} from "./tools/index.js";
import { registerExplainDecisionTool } from "./tools/explain-decision.js";
import { registerFindEquivalentsTool } from "./tools/find-equivalents.js";
import { registerGetIncidentTool } from "./tools/get-incident.js";
import { registerLevelQuotesTool } from "./tools/level-quotes.js";
import { registerPrequalifyVendorTool, vendorPrequalificationDeps } from "./tools/prequalify-vendor.js";
import { optionalNameplateReader, registerVerifyReceiptTool } from "./tools/verify-receipt.js";

const worldStore = () => worldStoreInvestigationSource(new ProcurementRepo(getDb()));
const leadTimeData = loadLeadTimeData();
const loadCompliance = createWorldStoreComplianceLoader(() => new EngineeringRepo(getDb()));

export function createServer(): McpServer {
  const server = new McpServer({
    name: "pactline",
    version: "0.1.0",
  });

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
  registerPlanRecoveryTool(server);
  registerVerifyReceiptTool(server, () => ({
    load: createWorldStoreReceivingLoader(
      () => new ProcurementRepo(getDb()),
      () => new EngineeringRepo(getDb()),
      () => postgresConfigApprovalReader(getDb()),
    ),
    reader: optionalNameplateReader(),
  }));

  // Operator read tools. Approval decisions and event ingestion are deliberately not exposed over MCP:
  // approvals must be granted by a named human through the API (AGENTS.md invariant 2).
  registerGetIncidentTool(server);
  registerExplainDecisionTool(server);

  return server;
}

/** Number of tools `createServer()` registers, read through an in-memory MCP client over the public protocol. */
export async function countRegisteredTools(): Promise<number> {
  const server = createServer();
  const client = new Client({ name: "pactline-probe", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    return tools.length;
  } finally {
    await client.close();
    await server.close();
  }
}
