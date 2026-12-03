import { ConfidenceSchema, EntityRefSchema, EXCERPT_MAX, LocatorSchema } from "@pactline/domain";
import { VENDOR_REGISTRY_IDS, VENDOR_REGISTRY_ID_FORMATS } from "@pactline/entity-resolver";
import { z } from "zod";

const jurisdiction = z.enum(["IN", "US"]);
const scope = z.enum(["supply", "install"]);
const timestamp = z.string().datetime({ offset: true });
const grade = z.enum(["PASS", "FLAG", "FAIL", "UNKNOWN"]);
type KnownGrade = Exclude<z.infer<typeof grade>, "UNKNOWN">;

export const registryDimensions = ["registration", "debarment", "certification", "financial", "legal", "safety", "performance_history"] as const;
export const registryRules: Record<(typeof registryDimensions)[number], Readonly<Record<string, KnownGrade>>> = {
  registration: { active: "PASS", inactive: "FAIL", struck_off: "FAIL" },
  debarment: { clear: "PASS", active: "FAIL" },
  certification: { current: "PASS", missing: "FLAG", expired: "FLAG" },
  financial: { verified: "PASS", adverse: "FLAG" },
  legal: { clear: "PASS", active_insolvency: "FLAG" },
  safety: { clear: "PASS", enforcement_action: "FLAG" },
  performance_history: { satisfactory: "PASS", adverse: "FLAG" },
};

const registryId = (key: (typeof VENDOR_REGISTRY_IDS)[number]) => z.string().trim().regex(VENDOR_REGISTRY_ID_FORMATS[key], `Invalid ${key} format`).optional();
export const NamedVendorSchema = z.object({
  name: z.string().trim().min(1).max(256),
  gstin: registryId("gstin"),
  cin: registryId("cin"),
  sam_uei: registryId("sam_uei"),
  website: z.string().url().optional(),
}).strict();

export const PrequalifyVendorInputSchema = z.object({
  vendor: z.union([EntityRefSchema.refine((ref) => ref.type === "vendor"), NamedVendorSchema]),
  jurisdiction,
  scope,
  case_id: z.string().min(1).nullable().optional(),
}).strict();
export type PrequalifyVendorInput = z.input<typeof PrequalifyVendorInputSchema>;

const RegistrySnapshotSchema = z.object({
  vendor: NamedVendorSchema,
  jurisdiction,
  scope: z.enum(["both", ...scope.options]).default("both"),
  dimension: z.enum(registryDimensions),
  record_id: z.string().trim().min(1).max(160).optional(),
  observation: z.string().min(1),
  source: z.object({
    kind: z.enum(["public_registry", "po"]).default("public_registry"),
    uri: z.string().min(1),
    title: z.string().min(1),
    publisher: z.string().min(1),
    retrieved_at: timestamp,
    expires_at: timestamp.optional(),
    locator: LocatorSchema,
    trust_tier: z.enum(["primary", "secondary", "synthetic"]),
  }).strict(),
  record_text: z.string().trim().min(1).max(EXCERPT_MAX),
}).strict().superRefine((snapshot, ctx) => {
  if (!Object.hasOwn(registryRules[snapshot.dimension], snapshot.observation)) {
    ctx.addIssue({ code: "custom", path: ["observation"], message: `Unknown observation for ${snapshot.dimension}` });
  }
  const tokens = new Set(snapshot.record_text.toUpperCase().match(/[A-Z0-9]+/g));
  for (const field of VENDOR_REGISTRY_IDS) {
    const identifier = snapshot.vendor[field];
    if (identifier && !tokens.has(identifier.toUpperCase())) {
      ctx.addIssue({ code: "custom", path: ["vendor", field], message: "Registry ID must appear in the cited record" });
    }
  }
});
export const VendorRegistryCacheSchema = z.array(RegistrySnapshotSchema);
export type RegistrySnapshot = z.output<typeof RegistrySnapshotSchema>;

export const PrequalScorecardSchema = z.object({
  scorecard: z.array(z.object({
    dimension: z.enum(["identity", ...registryDimensions]),
    status: grade,
    facts: z.array(z.string()),
    evidence: z.array(z.string()),
    confidence: ConfidenceSchema,
  }).strict()),
  overall: grade,
  match_confidence: z.number().min(0).max(1),
  possible_matches: z.array(z.object({
    name: z.string(),
    confidence: z.number().min(0).max(1),
    uri: z.string(),
    retrieved_at: timestamp,
  }).strict()),
  latency_ms: z.number().nonnegative(),
}).strict();
export type PrequalScorecard = z.output<typeof PrequalScorecardSchema>;
