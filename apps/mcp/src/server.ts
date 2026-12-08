// Builds the Pactline MCP server with every tool registered. Shared by the stdio and Streamable HTTP entry points.
// Expensive dependencies (registry and catalog files, model clients, loaders) are built once per process and reused
// by every server, so createServer() only registers tools and is cheap to call per HTTP request.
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
import { quoteLevelingSource } from "./tools/quote-leveling-source.js";
import { registerPrequalifyVendorTool, vendorPrequalificationDeps } from "./tools/prequalify-vendor.js";
import { optionalNameplateReader, registerVerifyReceiptTool } from "./tools/verify-receipt.js";

/** Runs `make` on first call and returns the same value afterwards. Keeps module import free of I/O and DB handles. */
function once<T>(make: () => T): () => T {
  let value: { result: T } | undefined;
  return () => {
    value ??= { result: make() };
    return value.result;
  };
}

const worldStore = once(() => worldStoreInvestigationSource(new ProcurementRepo(getDb())));
// PACTLINE_DATA_DIR points at a packaged data/ root (npm bundle); unset keeps the repo-relative default.
const dataDir = process.env.PACTLINE_DATA_DIR || undefined;
const leadTimeData = loadLeadTimeData(dataDir);
const loadCompliance = createWorldStoreComplianceLoader(() => new EngineeringRepo(getDb()));
const receivingLoader = createWorldStoreReceivingLoader(
  () => new ProcurementRepo(getDb()),
  () => new EngineeringRepo(getDb()),
  () => postgresConfigApprovalReader(getDb()),
);
// Reads the registry cache file once at startup, not once per request.
const vendorDeps = vendorPrequalificationDeps(process.env.PACTLINE_VENDOR_REGISTRY_CACHE);
const levelQuoteSource = quoteLevelingSource(
  process.env.PACTLINE_QUOTE_LEVELING_CATALOG ?? (dataDir ? `${dataDir}/fixtures/quote-leveling.json` : undefined),
);

const submittalDeps = once(() => ({ load: loadCompliance, extraction: optionalSubmittalExtractor() }));
const investigateDeps = once(() => ({ source: worldStore(), now: () => new Date(), model: optionalExtractionModel() }));
const forecastDeps = once(() => ({
  data: leadTimeData,
  // Connects only when a po_line_id asks for vendor history.
  history: { listVendorDeliveries: (poLineId: string) => worldStore().listVendorDeliveries(poLineId) },
  now: () => new Date(),
  model: optionalQuoteModel(),
}));
const receivingDeps = once(() => ({ load: receivingLoader, reader: optionalNameplateReader() }));

export function createServer(): McpServer {
  const server = new McpServer({
    name: "pactline",
    version: "0.1.0",
  });

  registerCheckSubmittalTool(server, submittalDeps);
  registerDeliveryRiskTool(server);
  registerFindEquivalentsTool(server);
  registerLevelQuotesTool(server, levelQuoteSource);
  registerInvestigateTool(server, investigateDeps);
  registerForecastLeadTimeTool(server, forecastDeps);
  registerPrequalifyVendorTool(server, vendorDeps);
  registerPlanRecoveryTool(server);
  registerVerifyReceiptTool(server, receivingDeps);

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
