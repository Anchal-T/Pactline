import { approvals, type DB, type EngineeringRepo, type ProcurementRepo } from "@pactline/db";
import { like } from "drizzle-orm";
import { asId, canonicalJson, EXCERPT_MAX, type POLineId, type ProductConfigId, type SourceRef } from "@pactline/domain";
import { sha256Hex } from "@pactline/domain/server";
import { convert, EFFICIENCY_CLASSES } from "@pactline/equipment-module";
import { z } from "zod";
import type { ComparedField, ExpectedValue, ReceivingSnapshot } from "./types.js";

type PoReader = Pick<ProcurementRepo, "getPoLine">;
type ConfigReader = Pick<EngineeringRepo, "getProductConfiguration">;

const positive = z.number().finite().positive();
/** Either the stored (SI) or the fixture (US-unit) configuration shape; motor data is optional in both. */
const specsSchema = z.object({
  impellerDiameterMm: positive.optional(),
  impeller_diameter_in: positive.optional(),
  speedRpm: positive.optional(),
  curve_speed_rpm: positive.optional(),
  market_frequency_hz: positive.optional(),
  /** The model as the manufacturer prints it; the row's `model` column may carry the family prefix. */
  model: z.string().trim().min(1).optional(),
  motor: z.object({
    phases: positive.optional(),
    voltageV: positive.optional(),
    frequencyHz: positive.optional(),
    efficiencyClass: z.enum(EFFICIENCY_CLASSES).optional(),
    ratedPowerKw: positive.optional(),
  }).nullish(),
}).passthrough();

/** Approval rows whose `config_rev` pin names a configuration, as `<config_id>@<revision>`. */
export interface ConfigApprovalReader {
  listConfigApprovals(configId: string): Promise<ReadonlyArray<{
    configRev: string | null;
    outcome: string;
    grantedRole: string;
    invalidatedAt: Date | null;
  }>>;
}

/** Postgres reader over `approvals`. Read-only. */
export function postgresConfigApprovalReader(db: DB): ConfigApprovalReader {
  return {
    listConfigApprovals: (configId) => db
      .select({ configRev: approvals.configRev, outcome: approvals.outcome, grantedRole: approvals.grantedRole, invalidatedAt: approvals.invalidatedAt })
      .from(approvals)
      .where(like(approvals.configRev, `${configId.replace(/[\\%_]/g, "\\$&")}@%`)),
  };
}

/**
 * The latest configuration revision an Engineer of Record granted and that no revision bump has invalidated.
 * Expiry is not checked: it bounds the authority to execute the approved action, not which revision was approved.
 */
export function approvedConfigRevision(configId: string, rows: Awaited<ReturnType<ConfigApprovalReader["listConfigApprovals"]>>): number | null {
  const revisions = rows
    .filter((row) => row.outcome === "GRANTED" && row.grantedRole === "ENGINEER_OF_RECORD" && row.invalidatedAt === null)
    .map((row) => row.configRev?.startsWith(`${configId}@`) ? Number(row.configRev.slice(configId.length + 1)) : NaN)
    .filter((revision) => Number.isInteger(revision) && revision > 0);
  return revisions.length ? Math.max(...revisions) : null;
}

/**
 * Expected nameplate values from the PO line and the product configuration it orders, with the revision an
 * Engineer of Record approved. Supply values the record omits stay missing, so the specialist reports them UNKNOWN.
 */
export function createWorldStoreReceivingLoader(procurement: () => PoReader, engineering: () => ConfigReader, approvalReader: () => ConfigApprovalReader) {
  return async (poLineId: string): Promise<ReceivingSnapshot | null> => {
    const line = await procurement().getPoLine(asId<POLineId>(poLineId));
    if (!line?.productConfigId) return null;
    const config = await engineering().getProductConfiguration(asId<ProductConfigId>(line.productConfigId));
    if (!config) return null;
    const approvedRevision = approvedConfigRevision(config.id, await approvalReader().listConfigApprovals(config.id));
    const specs = specsSchema.safeParse(config.specs);
    const data = specs.success ? specs.data : {};
    const motor = data.motor ?? undefined;
    // The seed stores `model` as "<family> <model>" (e.g. "e-1510 1.25BC"); plates print the model alone.
    const family = config.family?.trim();
    const printedModel = data.model
      ?? (family && config.model.startsWith(`${family} `) ? config.model.slice(family.length + 1).trim() : config.model);

    const poRecord = { id: line.id, product_config_id: line.productConfigId, quantity: Number(line.quantity), version: line.version };
    const values: Partial<Record<ComparedField, string | number>> = {
      manufacturer: config.manufacturer,
      model: printedModel,
      config_reference: config.id,
      impeller_diameter: data.impellerDiameterMm ?? (data.impeller_diameter_in ? convert(data.impeller_diameter_in, "in", "mm") : undefined),
      speed: data.speedRpm ?? data.curve_speed_rpm,
      motor_power: motor?.ratedPowerKw,
      voltage: motor?.voltageV,
      phases: motor?.phases,
      frequency: motor?.frequencyHz ?? data.market_frequency_hz,
      efficiency_class: motor?.efficiencyClass,
    };
    const configRecord = { id: config.id, revision: config.revision, ...values };
    const po = recordSource("po", `pactline://po_lines/${line.id}`, `PO line ${line.id}`, poRecord, line.updatedAt);
    const submittal = recordSource("submittal", `pactline://product_configurations/${config.id}@${config.revision}`,
      `Approved configuration ${config.id} revision ${config.revision}`, configRecord, config.createdAt);
    const required = new Set<ComparedField>(["voltage", "phases", "frequency", "motor_power", "efficiency_class"]);
    const expected: Partial<Record<ComparedField, ExpectedValue>> = {};
    for (const [field, value] of Object.entries(values) as [ComparedField, string | number | undefined][]) {
      if (value === undefined) continue;
      expected[field] = {
        value,
        source_ref: field === "config_reference" ? po.ref_id : submittal.ref_id,
        required: required.has(field),
        ...(field === "model" && config.model !== printedModel ? { also: [config.model] } : {}),
      };
    }
    return {
      po_line: { id: line.id, quantity: poRecord.quantity, revision: line.version },
      approved_config: { id: config.id, revision: config.revision, approved_revision: approvedRevision },
      expected,
      sources: [po, submittal],
    };
  };
}

function recordSource(kind: "po" | "submittal", uri: string, title: string, record: object, at: Date): SourceRef {
  const text = canonicalJson(record);
  return {
    ref_id: `${kind}:${sha256Hex(uri).slice(0, 12)}`,
    kind,
    uri,
    title,
    publisher: "Pactline world store",
    retrieved_at: at.toISOString(),
    content_hash: `sha256:${sha256Hex(text)}`,
    locator: { json_path: "$" },
    excerpt: text.slice(0, EXCERPT_MAX),
    trust_tier: "primary",
  };
}
