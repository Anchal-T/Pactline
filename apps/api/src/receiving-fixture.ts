// SANDBOX FIXTURE. The expected nameplate values for PO line pol-pump-001 when the API runs without a
// database: the substitute Bell & Gossett configuration the demo incident was approved against, in the same
// shape createWorldStoreReceivingLoader returns. Sources are marked trust_tier "synthetic".
import type { SourceRef } from "@pactline/domain";
import type { ReceivingSnapshot } from "@pactline/agent-workers";

export const SANDBOX_PO_LINE_ID = "pol-pump-001";

const HASH = `sha256:${"b".repeat(64)}`;

const source = (ref_id: string, kind: "po" | "submittal", excerpt: string): SourceRef => ({
  ref_id,
  kind,
  uri: `sandbox://${kind}/${ref_id}`,
  title: `Sandbox ${kind}`,
  publisher: "Pactline sandbox",
  retrieved_at: "2026-12-01T00:00:00Z",
  content_hash: HASH,
  locator: { json_path: "$" },
  excerpt,
  trust_tier: "synthetic",
});

const sub = (value: string | number, required = false) => ({ value, source_ref: "submittal:cfg", required });

export const sandboxReceivingSnapshot: ReceivingSnapshot = {
  po_line: { id: SANDBOX_PO_LINE_ID, quantity: 2, revision: 3 },
  approved_config: { id: "cfg-bg-e1510-125bc-950-1750", revision: 2, approved_revision: 2 },
  expected: {
    manufacturer: sub("Bell & Gossett (Xylem)"),
    model: sub("1.25BC"),
    config_reference: { value: "cfg-bg-e1510-125bc-950-1750", source_ref: "po:pol-pump-001", required: false },
    impeller_diameter: sub(241.3),
    speed: sub(1750),
    motor_power: sub(3.7285, true),
    voltage: sub(208, true),
    phases: sub(3, true),
    frequency: sub(60, true),
    efficiency_class: sub("IE3", true),
  },
  sources: [
    source("po:pol-pump-001", "po", "pol-pump-001 qty 2 cfg-bg-e1510-125bc-950-1750 rev 3"),
    source("submittal:cfg", "submittal", "1.25BC 9.5 in 1750 rpm 5 hp 208 V 3 ph 60 Hz IE3"),
  ],
};

/** Resolves only the sandbox PO line; any other id abstains exactly like an unknown line in the world store. */
export const sandboxReceivingLoader = async (poLineId: string): Promise<ReceivingSnapshot | null> =>
  poLineId === SANDBOX_PO_LINE_ID ? sandboxReceivingSnapshot : null;
