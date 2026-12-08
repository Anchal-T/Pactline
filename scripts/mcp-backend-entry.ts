// Entry point for the backend MCP server (bundled with api/worker).
// Sets PACTLINE_DATA_DIR to the bundled data directory before importing the MCP server.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = join(__dirname, "..", "data");

process.env.PACTLINE_DATA_DIR = dataDir;
process.env.PACTLINE_QUOTE_LEVELING_CATALOG = join(dataDir, "fixtures", "quote-leveling.json");

await import("../apps/mcp/src/index.ts");
