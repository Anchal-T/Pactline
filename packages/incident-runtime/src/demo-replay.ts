import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventNormalizer, type NormalizedEvent } from "@pactline/domain";
import { type IncidentRuntime, type StoreOutcome } from "./incident-runtime.js";

interface DemoMetadata {
  expected_ingress: StoreOutcome;
  expected_behavior: string;
  expected_tainted_fields?: string[];
  requires_verified_recovery?: boolean;
}

interface ReplayCase {
  events: string[];
  seed?: string;
}

interface RecoverySeed {
  project_id: string;
  incident_id: string;
  po_line_id: string;
  product_config_id: string;
  offer_id: string;
  status: string;
  required_qty: number;
  accepted_qty: number;
  authorization_ref: string;
  confirmed_execution_ref: string;
}

export function demoManifest(directory: string): Record<string, ReplayCase> {
  return readJson(directory, "replay-manifest.json");
}

function readJson<T>(directory: string, file: string): T {
  try {
    return JSON.parse(readFileSync(join(directory, file), "utf8")) as T;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${file}: ${detail}`);
  }
}

function readRecoverySeed(directory: string, file: string): RecoverySeed {
  const seed = readJson<RecoverySeed | null>(directory, file);
  if (
    seed?.status !== "MITIGATED" ||
    seed.accepted_qty !== 0 ||
    !Number.isSafeInteger(seed.required_qty) ||
    seed.required_qty < 1 ||
    !seed.authorization_ref?.startsWith("sandbox://") ||
    !seed.confirmed_execution_ref?.startsWith("sandbox://")
  ) {
    throw new Error(`${file}: expected a sandbox recovery seed with confirmed execution and zero accepted units`);
  }
  return seed;
}

function matchesRecovery(event: NormalizedEvent, seed: RecoverySeed): boolean {
  if (
    event.project_id !== seed.project_id ||
    event.correlation_id !== seed.incident_id ||
    event.subject_type !== "POLine" ||
    event.subject_id !== seed.po_line_id
  ) {
    return false;
  }
  if (event.type === "VendorCommitmentChanged") return event.payload.offer_id === seed.offer_id;

  return event.payload.po_line_id === seed.po_line_id &&
    event.payload.product_config_id === seed.product_config_id &&
    (event.payload.required_qty === undefined || event.payload.required_qty === seed.required_qty);
}

interface DemoStep {
  file: string;
  event: NormalizedEvent;
  metadata: DemoMetadata;
}

export function loadDemoReplay(directory: string, path: string, scenario: ReplayCase) {
  if (!Array.isArray(scenario.events) || scenario.events.length === 0) {
    throw new Error(`${path}: the replay manifest must list at least one event`);
  }

  const seed = scenario.seed ? readRecoverySeed(directory, scenario.seed) : undefined;
  let previous = new Date(0);
  const steps = scenario.events.map((file): DemoStep => {
    const raw = readJson<{ fixture?: DemoMetadata } | null>(directory, file);
    const metadata = raw?.fixture;
    if (typeof metadata?.expected_behavior !== "string" || metadata.expected_behavior.trim() === "") {
      throw new Error(`${file}: expected a description of the intended behavior`);
    }
    const normalized = EventNormalizer.normalize(raw);
    if (!normalized.success || !normalized.event) {
      throw new Error(`${file}: ${normalized.error ?? "event normalization failed"}`);
    }
    const event = normalized.event;
    const payloadError = EventNormalizer.validatePayload(event);
    if (payloadError) throw new Error(`${file}: ${payloadError}`);
    if (metadata.requires_verified_recovery && (!seed || !matchesRecovery(event, seed))) {
      throw new Error(`${file}: expected a verified recovery seed matching this incident, PO line and candidate`);
    }
    if (event.received_at < previous || event.received_at < event.occurred_at) {
      throw new Error(`${file}: received_at is out of replay order`);
    }
    for (const field of metadata.expected_tainted_fields ?? []) {
      if (!event.tainted_fields.includes(field)) throw new Error(`${file}: expected ${field} to be tainted`);
    }
    previous = event.received_at;
    return { file, event, metadata };
  });
  return { seed, steps };
}

export async function replayDemoStep(runtime: Pick<IncidentRuntime, "ingestEvent">, { file, event, metadata }: DemoStep) {
  const result = await runtime.ingestEvent(event);
  if (!result.success) throw new Error(`${file}: ${result.error ?? "ingestion failed"}`);
  const outcome: StoreOutcome = result.out_of_order ? "out_of_order" : result.duplicate ? "duplicate" : "stored";
  if (outcome !== metadata.expected_ingress) {
    throw new Error(`${file}: expected ${metadata.expected_ingress}, got ${outcome}`);
  }
  return {
    file,
    eventType: event.type,
    occurredAt: event.occurred_at.toISOString(),
    receivedAt: event.received_at.toISOString(),
    outcome,
    annotation: metadata.expected_behavior,
  };
}
