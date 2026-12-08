// Entry point for the publishable npm bundle (scripts/bundle-mcp-publish.mjs).
// esbuild inlines this file, so import.meta.url below resolves to the bundled
// dist/index.js inside the installed package — data/ sits next to dist/.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

process.env.PACTLINE_DATA_DIR ??= join(packageRoot, "data");
process.env.PACTLINE_QUOTE_LEVELING_CATALOG ??= join(packageRoot, "data", "fixtures", "quote-leveling.json");

await import("../apps/mcp/src/index.ts");
