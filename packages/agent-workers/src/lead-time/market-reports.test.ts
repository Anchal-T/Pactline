// Guards data/market-reports/lead-time-priors.json: every verified figure must be traceable to its verbatim excerpt.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MarketReportPriorSchema } from "./types.js";

const registryPath = fileURLToPath(new URL("../../../../data/market-reports/lead-time-priors.json", import.meta.url));
const registry = JSON.parse(readFileSync(registryPath, "utf8")) as { _note: string; entries: unknown[] };
const entries = registry.entries.map((e) => MarketReportPriorSchema.parse(e));

const sha256 = (s: string) => `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;
/** Numbers as written in the excerpt, so "30–52" yields 30 and 52 but "132" does not yield 13. */
const numbersIn = (s: string) => new Set((s.match(/\d+(?:\.\d+)?/g) ?? []).map(Number));

describe("market-report lead-time registry", () => {
  it("has a note and at least one entry, with unique ref_ids", () => {
    expect(registry._note.length).toBeGreaterThan(0);
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries.map((e) => e.ref_id)).size).toBe(entries.length);
  });

  for (const e of entries) {
    if (e.verified) {
      it(`${e.ref_id}: excerpt, hash and range agree`, () => {
        expect(e.excerpt.trim().length).toBeGreaterThan(0);
        expect(e.content_hash).toBe(sha256(e.excerpt));
        expect(e.range_weeks).not.toBeNull();
        const nums = numbersIn(e.excerpt);
        expect(nums.has(e.range_weeks!.lo)).toBe(true);
        expect(nums.has(e.range_weeks!.hi)).toBe(true);
        expect(e.range_weeks!.lo).toBeLessThanOrEqual(e.range_weeks!.hi);
      });
    } else {
      it(`${e.ref_id}: unverified entry carries no figure`, () => {
        expect(e.range_weeks).toBeNull();
        expect(e.content_hash).toBeNull();
      });
    }
  }
});
