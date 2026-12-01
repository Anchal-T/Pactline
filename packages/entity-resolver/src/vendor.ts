import type { MatchDecision } from "./matcher.js";
import { jaroWinkler } from "./similarity.js";

export const VENDOR_REGISTRY_IDS = ["gstin", "cin", "sam_uei"] as const;

export interface VendorIdentity {
  name: string;
  gstin?: string;
  cin?: string;
  sam_uei?: string;
  website?: string;
}

export function matchVendorIdentity(
  vendor: VendorIdentity,
  registryVendor: VendorIdentity,
  jurisdiction: "IN" | "US",
): { decision: MatchDecision; confidence: number } {
  const identifiers = jurisdiction === "IN" ? (["gstin", "cin"] as const) : (["sam_uei"] as const);
  const comparable = identifiers.filter((key) => vendor[key]?.trim() && registryVendor[key]?.trim());
  if (comparable.some((key) => vendor[key]?.trim().toUpperCase() !== registryVendor[key]?.trim().toUpperCase())) {
    return { decision: "NON_MATCH", confidence: 0 };
  }
  if (comparable.length) return { decision: "MATCH", confidence: 1 };

  const name = normalizeName(vendor.name);
  const registryName = normalizeName(registryVendor.name);
  const similarity = name && registryName ? jaroWinkler(name, registryName) : 0;
  const website = hostname(vendor.website);
  const sameWebsite = website && website === hostname(registryVendor.website);
  // Names and websites identify leads for a reviewer. Only an official ID can clear the gate.
  if (similarity >= 0.92 || sameWebsite) return { decision: "POSSIBLE", confidence: 0.7 * Math.max(similarity, sameWebsite ? 1 : 0) };
  return { decision: "NON_MATCH", confidence: 0 };
}

function normalizeName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function hostname(website: string | undefined): string | undefined {
  if (!website || !URL.canParse(website)) return undefined;
  const url = new URL(website);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  return url.hostname.replace(/^www\./, "");
}
