import { canonicalJson } from "@pactline/domain";
import { sha256Hex } from "@pactline/domain/server";

/**
 * Order-independent digest of every field of every record, for idempotency keys: any change to a value that can
 * change a specialist's result changes the key, so a replay cache never serves a stale answer.
 */
export function contentDigest(records: readonly unknown[]): string {
  return `sha256:${sha256Hex(canonicalJson(records.map((r) => canonicalJson(r)).sort()))}`;
}
