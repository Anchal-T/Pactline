import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { QuoteScopeDefinitionSchema, type QuoteLevelingSource } from "@pactline/agent-workers";
import type { SourceRef } from "@pactline/domain";
import { sha256Hex } from "@pactline/domain/server";
import { z } from "zod";

const fixturePath = fileURLToPath(new URL("../../../../data/fixtures/quote-leveling.json", import.meta.url));
const timestamp = z.string().datetime({ offset: true });
const catalogSchema = z.object({
  retrieved_at: timestamp,
  trust_tier: z.enum(["primary", "synthetic"]),
  documents: z.record(z.object({ path: z.string().min(1), uri: z.string().min(1) }).strict()),
  scopes: z.record(QuoteScopeDefinitionSchema),
}).strict();
const pdfToText = promisify(execFile);
const PDF_LIMIT_BYTES = 10 * 1024 * 1024;

export function quoteLevelingSource(path = fixturePath): QuoteLevelingSource {
  const catalogPath = resolve(path);
  const uri = catalogPath === fixturePath ? "repo://data/fixtures/quote-leveling.json" : pathToFileURL(catalogPath).href;
  const load = async () => {
    const text = await readFile(catalogPath, "utf8");
    return { data: catalogSchema.parse(JSON.parse(text)), contentHash: "sha256:" + sha256Hex(text) };
  };
  let loaded: ReturnType<typeof load> | undefined;
  const catalog = () => loaded ??= load();

  return {
    async getQuote(ref) {
      const { data } = await catalog();
      const entry = Object.hasOwn(data.documents, ref) ? data.documents[ref] : undefined;
      if (!entry) return null;
      const pdfPath = resolve(dirname(catalogPath), entry.path);
      try {
        const info = await stat(pdfPath);
        if (!info.isFile() || info.size > PDF_LIMIT_BYTES) return null;
        const bytes = await readFile(pdfPath);
        const { stdout } = await pdfToText("pdftotext", ["-layout", "-enc", "UTF-8", pdfPath, "-"], { timeout: 10_000, maxBuffer: 512 * 1024 });
        if (!stdout.trim() || !bytes.equals(await readFile(pdfPath))) return null;
        return {
          uri: entry.uri,
          title: basename(pdfPath),
          retrieved_at: data.retrieved_at,
          content_hash: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
          trust_tier: data.trust_tier === "synthetic" ? "synthetic" : "vendor_claim",
          pages: stdout.split("\f"),
        };
      } catch {
        return null;
      }
    },
    async getScope(ref) {
      const { data, contentHash } = await catalog();
      const scope = Object.hasOwn(data.scopes, ref) ? data.scopes[ref] : undefined;
      if (!scope) return null;
      const cite = (suffix: string, excerpt: string): SourceRef => ({
        ref_id: "s8.scope." + sha256Hex(ref + suffix),
        kind: "spec_section",
        uri,
        title: "Quote comparison scope " + ref,
        retrieved_at: data.retrieved_at,
        content_hash: contentHash,
        locator: { json_path: "$.scopes[" + JSON.stringify(ref) + "]" + suffix },
        excerpt,
        trust_tier: data.trust_tier,
      });
      return {
        source: cite(".basis", scope.basis),
        items: scope.items,
        allowances: scope.allowances.map(({ item, currency, amount_minor, quantity, basis }, index) => ({
          item, currency, amount_minor, quantity, source: cite(".allowances[" + index + "].basis", basis),
        })),
      };
    },
  };
}
