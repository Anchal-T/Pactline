// Direct-call contract test (ANC-51): an MCP client connects to createServer(), lists every tool and calls each one
// with a sandbox fixture, over the in-memory transport and over Streamable HTTP with a bearer token (the hosted path
// Amber uses). Every answer must be structured JSON that carries a confidence score and resolvable source citations.
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  NAMEPLATE_SCHEMA,
  loadLeadTimeData,
  type ComplianceSnapshot,
  type DeliveryRiskSnapshot,
  type ReceivingDeps,
  type ReceivingSnapshot,
} from "@pactline/agent-workers";
import {
  ConfidenceSchema,
  SourceRefSchema,
  asId,
  specialistResultSchema,
  type ActivityId,
  type MaterialNeedId,
  type ProductConfigId,
  type RequirementId,
  type RequirementSetId,
  type SourceRef,
} from "@pactline/domain";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpHttpServer } from "./http.js";
import { createServer, type ServerDeps } from "./server.js";
import { vendorPrequalificationDeps } from "./tools/prequalify-vendor.js";
import type { IncidentReader } from "./tools/get-incident.js";

// ---------------------------------------------------------------------------------------------------------------
// Sandbox fixtures (synthetic records, no real equipment or vendor).
// ---------------------------------------------------------------------------------------------------------------

const NOW = new Date("2026-12-02T10:00:00.000Z");
const now = () => NOW;
const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

function documentRef(ref_id: string, kind: SourceRef["kind"], page: number, excerpt: string): SourceRef {
  return {
    ref_id, kind, uri: `sandbox://${ref_id}.pdf`, title: `${ref_id}.pdf`, retrieved_at: NOW.toISOString(),
    content_hash: sha(excerpt), locator: { page, bbox: [0.1, 0.1, 0.8, 0.2] }, excerpt, trust_tier: "synthetic",
  };
}

const deliverySnapshot: DeliveryRiskSnapshot = {
  network: {
    startDate: "2027-01-04",
    calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"], holidays: [] },
    activities: [{ id: asId<ActivityId>("install"), durationWorkdays: 2 }],
    dependencies: [],
  },
  poLineVersion: 4,
  needs: [{ id: asId<MaterialNeedId>("need-1"), activityId: asId<ActivityId>("install"), requiredUsableDate: "2027-01-12", readinessBufferDays: 1 }],
  evidence: [],
  forecastArrivalDate: "2027-01-05",
  projectTargetDate: "2027-01-12",
};

const specRef = documentRef("specified-voltage", "spec_section", 2, "The pump motor shall support 208 V.");
const submittalRef = documentRef("selected-motor", "submittal", 3, "Motor supply: 208 V.");
const voltageId = "motor-voltage" as RequirementId;
const complianceSnapshot: ComplianceSnapshot = {
  requirementSet: {
    id: "reqset-pump-r2" as RequirementSetId,
    revision: 2,
    requirements: [{
      id: voltageId, mandatory: true, kind: "NUMERIC", property: "voltage_v", unit: "V",
      comparison: { op: "EQ", value: 208 }, source: { document: specRef.uri, section: "Motor supply" },
    }],
  },
  configuration: {
    id: "cfg-wire-test" as ProductConfigId, manufacturer: "Sandbox Pumps", model: "Sandbox ES",
    impellerDiameterMm: 210, speedRpm: 1750, fluid: "water",
    attributes: { voltage_v: { value: 208, unit: "V", evidenceRef: submittalRef.ref_id } },
  },
  configRevision: 1,
  specSources: { [voltageId]: specRef },
  submittalSources: { [submittalRef.ref_id]: submittalRef },
};

const emailExcerpt = "The shipment is on hold while our lab repeats the hydrostatic pressure test.";

const receivingSnapshot: ReceivingSnapshot = {
  po_line: { id: "pol-pump-001", quantity: 1, revision: 1 },
  approved_config: { id: "cfg-bg-e1510-125bc-950-1750", revision: 1, approved_revision: 1 },
  expected: {
    config_reference: { value: "cfg-bg-e1510-125bc-950-1750", source_ref: "po:1", required: false },
    voltage: { value: 208, source_ref: "po:1", required: true },
    phases: { value: 3, source_ref: "po:1", required: true },
    frequency: { value: 60, source_ref: "po:1", required: true },
  },
  sources: [{
    ref_id: "po:1", kind: "po", uri: "sandbox://po/pol-pump-001", title: "Sandbox PO line", retrieved_at: NOW.toISOString(),
    content_hash: `sha256:${"b".repeat(64)}`, locator: {}, excerpt: "pol-pump-001 208 V 3 ph 60 Hz", trust_tier: "synthetic",
  }],
};
const plate = "Configuration reference: cfg-bg-e1510-125bc-950-1750\nSerial: SBX-1\nVoltage: 208 V\nPhase: 3 ph\nFrequency: 60 Hz";
const reading = (value: string | number, excerpt: string, unit?: string) => ({ value, ...(unit === undefined ? {} : { unit }), excerpt });
const nameplateReader: NonNullable<ReceivingDeps["reader"]> = {
  schema: NAMEPLATE_SCHEMA,
  async invoke() {
    return {
      output: {
        legible: true, manufacturer: null, model: null, impeller_diameter: null, speed: null, motor_power: null,
        efficiency_class: null, rated_flow: null, rated_head: null,
        config_reference: reading("cfg-bg-e1510-125bc-950-1750", "Configuration reference: cfg-bg-e1510-125bc-950-1750"),
        serial: reading("SBX-1", "Serial: SBX-1"),
        voltage: reading(208, "Voltage: 208 V", "V"),
        phases: reading(3, "Phase: 3 ph", "ph"),
        frequency: reading(60, "Frequency: 60 Hz", "Hz"),
      },
      usage: { model: "sandbox-vision", tokens_in: 800, tokens_out: 100, usd: 0, ms: 1 },
    };
  },
};

type IncidentRow = NonNullable<Awaited<ReturnType<IncidentReader["getIncident"]>>>;
type Trail = Awaited<ReturnType<IncidentReader["explainIncident"]>>;
const incidentRow = {
  id: "INC-0412", projectId: "proj-demo", packageId: "pkg-chw-pumps", materialNeedId: "need-1", poLineId: "pol-pump-001",
  status: "AWAITING_APPROVAL", severity: "CRITICAL", owner: "manager-001", nextAction: "Decide on the expedite plan",
  blocker: null, nextReviewAt: new Date("2026-12-03T10:00:00Z"), requiredQty: "2", acceptedQty: "0",
  scheduleDisposition: null, waiverApprovalId: null, version: 7, followUps: 1, reviewFailures: 0,
  createdAt: new Date("2026-11-30T10:00:00Z"), updatedAt: NOW, closedAt: null,
} as unknown as IncidentRow;
const trail = {
  decisions: [{ recordId: "dec-1", kind: "PLAN", body: { plan_rev: "plan-2" }, recordedAt: NOW }],
  tasks: [{
    taskId: "task-1", role: "INVESTIGATION", objective: "Why is PO line pol-pump-001 late?", status: "COMPLETED",
    attemptCount: 1, createdAt: new Date("2026-12-01T10:00:00Z"), completedAt: NOW, error: null,
  }],
} as unknown as Trail;
const incidents: IncidentReader = {
  getIncident: async (id) => (id === incidentRow.id ? incidentRow : null),
  explainIncident: async () => trail,
};

const fixtureDeps: ServerDeps = {
  now,
  submittal: () => ({ load: async () => complianceSnapshot, now }),
  deliveryRisk: async () => structuredClone(deliverySnapshot),
  equivalents: () => ({ source: { load: async () => null }, now }),
  quotes: { getQuote: async () => null, getScope: async () => null },
  investigate: () => ({
    now,
    source: { listCommitments: async () => [], listVendorDeliveries: async () => [] },
    model: {
      async invoke() {
        return {
          output: { ship_date: null, po_ref: "PO-1482", reason_code: "QUALITY_HOLD", reason_excerpt: emailExcerpt },
          usage: { model: "fixture", tokens_in: 100, tokens_out: 20, usd: 0, ms: 1 },
        };
      },
    },
  }),
  forecast: () => ({ now, data: loadLeadTimeData() }),
  vendors: vendorPrequalificationDeps(undefined),
  recovery: () => ({ now, source: { getContext: async () => null, getOffer: async () => null, getScenario: async () => null } }),
  receiving: () => ({ load: async () => receivingSnapshot, reader: nameplateReader }),
  incidents: () => incidents,
};

// ---------------------------------------------------------------------------------------------------------------
// One call per tool. `cites` marks fixtures rich enough that the answer must cite at least one source.
// ---------------------------------------------------------------------------------------------------------------

interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  /** Specialist tools answer in the shared SpecialistResult envelope; operator reads return a payload plus confidence and evidence. */
  envelope: boolean;
  cites: boolean;
  /** Envelope status the fixture should produce; abstentions prove the tool says so instead of guessing. */
  status?: "OK" | "ABSTAINED" | "NEEDS_HUMAN";
}

const CALLS: ToolCall[] = [
  { name: "pactline_assess_delivery_risk", status: "OK", envelope: true, cites: true, args: { po_line_id: "po-line-1", schedule_rev: "sched-7", revised_forecast_date: "2027-01-05" } },
  { name: "pactline_investigate", status: "ABSTAINED", envelope: true, cites: true, args: {
    po_line_id: "line-1482",
    vendor_emails: [{ text: `Subject: PO-1482\n${"Thank you for your patience. ".repeat(14)}\n${emailExcerpt}`, evidence_ref: "sandbox://email/held-for-retest" }],
  } },
  { name: "pactline_check_submittal", status: "OK", envelope: true, cites: true, args: { requirement_set_id: "reqset-pump-r2", product_config_id: "cfg-wire-test", evidence_refs: [submittalRef.ref_id] } },
  { name: "pactline_find_equivalents", status: "ABSTAINED", envelope: true, cites: false, args: { project_id: "proj-test", requirement_set_id: "missing", quantity: 2, need_by: "2026-12-30" } },
  { name: "pactline_plan_recovery", status: "NEEDS_HUMAN", envelope: true, cites: false, args: { incident_id: "INC-UNKNOWN" } },
  { name: "pactline_forecast_lead_time", status: "OK", envelope: true, cites: true, args: {
    product_class: "hvac_centrifugal_pump", order_date: "2026-12-01",
    quote: { lead_time_weeks_min: 8, lead_time_weeks_max: 10, basis: "ARO", evidence_ref: "sandbox://quotes/q-1" },
  } },
  { name: "pactline_level_quotes", status: "NEEDS_HUMAN", envelope: true, cites: false, args: { quotes: ["offer-sandbox-a", "offer-sandbox-b"], scope_ref: "req-sandbox", quantity: 2 } },
  { name: "pactline_prequalify_vendor", status: "NEEDS_HUMAN", envelope: true, cites: false, args: { vendor: { name: "Sandbox Pump Supply" }, jurisdiction: "IN", scope: "supply" } },
  { name: "pactline_verify_receipt", status: "OK", envelope: true, cites: true, args: {
    po_line_id: "pol-pump-001",
    units: [{ unit_id: "u1", photos: [{ evidence_ref: "photo-u1", uri: "sandbox://photos/u1.png", content_hash: `sha256:${"b".repeat(64)}`, captured_at: "2026-12-28T10:00:00Z", transcript: plate, trust_tier: "synthetic" }] }],
  } },
  { name: "pactline_get_incident", envelope: false, cites: true, args: { incident_id: "INC-0412" } },
  { name: "pactline_explain_decision", envelope: false, cites: true, args: { incident_id: "INC-0412" } },
];

/** ANC-51's tool list, by original intent, mapped to the tool that covers it. */
const ANC51_COVERAGE: Record<string, string> = {
  analyze_schedule_impact: "pactline_assess_delivery_risk",
  investigate_procurement_issue: "pactline_investigate",
  check_compliance: "pactline_check_submittal",
  find_alternatives: "pactline_find_equivalents",
  evaluate_recovery_options: "pactline_plan_recovery",
  get_incident_status: "pactline_get_incident",
};

const AnyEnvelope = specialistResultSchema(z.unknown());

// ---------------------------------------------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------------------------------------------

const TOKEN = "direct-call-test-token";
const httpServers: Server[] = [];

async function inMemoryClient(): Promise<{ client: Client; close: () => Promise<unknown> }> {
  const server = createServer(fixtureDeps);
  const client = new Client({ name: "direct-call-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

async function httpClient(): Promise<{ client: Client; close: () => Promise<unknown> }> {
  const http = createMcpHttpServer({ createMcpServer: () => createServer(fixtureDeps), toolCount: CALLS.length, authToken: TOKEN });
  httpServers.push(http);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  const { port } = http.address() as AddressInfo;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
  });
  const client = new Client({ name: "direct-call-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

const MODEL_ENV = ["DATABASE_URL", "LLM_API_KEY", "OPENAI_API_KEY"] as const;
const savedEnv = Object.fromEntries(MODEL_ENV.map((name) => [name, process.env[name]]));
beforeEach(() => {
  for (const name of MODEL_ENV) delete process.env[name];
});
afterEach(() => {
  for (const name of MODEL_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});
afterAll(() => {
  for (const server of httpServers.splice(0)) server.close();
});

describe.each([
  ["in-memory", inMemoryClient],
  ["Streamable HTTP with bearer auth", httpClient],
])("every tool answers a direct call over %s", (_transport, connect) => {
  let session: Awaited<ReturnType<typeof inMemoryClient>>;
  beforeAll(async () => {
    session = await connect();
  });
  afterAll(async () => {
    await session.close();
  });

  it("lists exactly the fixture-covered tools, each with JSON input and an output schema that requires confidence and evidence", async () => {
    const { tools } = await session.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(CALLS.map((c) => c.name).sort());
    expect(tools.map((t) => t.name)).not.toContain("pactline_submit_approval");
    for (const capability of Object.values(ANC51_COVERAGE)) expect(tools.map((t) => t.name)).toContain(capability);
    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      const output = tool.outputSchema as { type: string; properties: Record<string, unknown>; required: string[] } | undefined;
      expect(output?.type, tool.name).toBe("object");
      expect(Object.keys(output!.properties), tool.name).toEqual(expect.arrayContaining(["confidence", "evidence"]));
      expect(output!.required, tool.name).toEqual(expect.arrayContaining(["confidence", "evidence"]));
    }
  });

  it.each(CALLS)("$name returns structured JSON with a confidence score and resolvable citations", async (call) => {
    const response = await session.client.callTool({ name: call.name, arguments: call.args });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect((response.content as Array<{ type: string }>)[0]?.type).toBe("text");
    const structured = response.structuredContent as Record<string, unknown>;
    expect(structured).toBeTypeOf("object");

    const confidence = ConfidenceSchema.parse(structured.confidence);
    expect(confidence.score).toBeGreaterThanOrEqual(0);
    expect(confidence.score).toBeLessThanOrEqual(1);
    const evidence = z.array(SourceRefSchema).parse(structured.evidence);
    if (call.cites) expect(evidence.length, `${call.name} should cite its sources`).toBeGreaterThan(0);

    if (call.envelope) {
      // The envelope schema rejects any finding, assertion or handoff ref that is not in `evidence`.
      const envelope = AnyEnvelope.parse(structured);
      expect(envelope.status).toBe(call.status);
      for (const finding of envelope.findings) {
        if (finding.verdict === "PASS" || finding.verdict === "FAIL") {
          expect(finding.evidence.length, `${call.name} finding ${finding.finding_id} must cite a source`).toBeGreaterThan(0);
        }
      }
    } else {
      // Operator reads: every decision and task points at a cited row.
      const ids = new Set(evidence.map((ref) => ref.ref_id));
      for (const key of ["decisions", "tasks"]) {
        for (const item of (structured[key] as Array<{ evidence_ref: string }> | undefined) ?? []) expect(ids).toContain(item.evidence_ref);
      }
    }
  });
});
