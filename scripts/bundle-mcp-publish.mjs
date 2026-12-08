// Builds the publishable @pactline/mcp npm package into publish/mcp/.
// The workspace packages are private and export TypeScript source, so the MCP
// server is bundled into a single self-contained dist/index.js (same approach
// as bundle-backend.mjs) and the data files its tools read are copied alongside.
//
//   node scripts/bundle-mcp-publish.mjs
//   cd publish/mcp && npm publish
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "publish", "mcp");

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist"), { recursive: true });
mkdirSync(join(out, "data"), { recursive: true });

await build({
  entryPoints: [join(root, "scripts", "mcp-publish-entry.ts")],
  outfile: join(out, "dist", "index.js"),
  bundle: true,
  minify: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Some bundled CommonJS dependencies call require() on Node builtins.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  // Optional native addon that `pg` only loads when asked to.
  external: ["pg-native"],
  logLevel: "info",
});

// Data the bundled tools read at runtime. Everything degrades to UNKNOWN/empty
// when absent, but these keep the demo tools functional offline.
const dataCopies = [
  ["eval/lead-time", "eval/lead-time"],
  ["market-reports", "market-reports"],
  ["fixtures/quote-leveling.json", "fixtures/quote-leveling.json"],
  ["fixtures/quotes", "fixtures/quotes"],
];
for (const [from, to] of dataCopies) {
  cpSync(join(root, "data", from), join(out, "data", to), { recursive: true });
}

// Release version lives in apps/mcp/package.json — bump it there before each publish.
const mcpPackage = JSON.parse(readFileSync(join(root, "apps", "mcp", "package.json"), "utf8"));
const packageJson = {
  name: "@amber-pactline/mcp",
  version: mcpPackage.version,
  description: "Pactline procurement-continuity MCP server: read-only specialist tools for vendor prequalification, quote leveling, lead-time forecasting, submittal compliance, and incident investigation.",
  type: "module",
  bin: { "pactline-mcp": "dist/index.js" },
  files: ["dist", "data"],
  engines: { node: ">=22.0.0" },
  license: "UNLICENSED",
  repository: { type: "git", url: "git+https://github.com/Anchal-T/Pactline.git" },
  homepage: "https://github.com/Anchal-T/Pactline#readme",
};
writeFileSync(join(out, "package.json"), JSON.stringify(packageJson, null, 2) + "\n");

writeFileSync(
  join(out, "README.md"),
  `# @amber-pactline/mcp

Pactline MCP server — autonomous procurement-continuity operator exposing 11 read-only specialist tools for commercial HVAC equipment procurement. Tools return structured JSON with confidence scores, source citations, and report UNKNOWN when evidence is missing.

## What this package does

Pactline is a deterministic state machine that keeps required equipment technically compliant and available by required-on-site dates. This MCP server exposes its specialist analysis tools to AI agents like Amber, enabling them to:

- Investigate late deliveries and reconcile vendor commitment history
- Pre-qualify vendors against registry evidence
- Level and compare pump-package quotes on a common scope
- Forecast realistic lead-time ranges with conformal intervals
- Check submittals against approved specifications
- Verify nameplate receipts against PO lines
- Assess delivery risk and schedule impact
- Find equivalent pumps in a curated catalog
- Plan and compare recovery options for incidents
- Query incident state and decision history

## Installation

### Claude Desktop, Cursor, and other MCP clients

Add to your MCP client configuration:

\`\`\`json
{
  "mcpServers": {
    "pactline": {
      "command": "npx",
      "args": ["-y", "@amber-pactline/mcp"]
    }
  }
}
\`\`\`

### Streamable HTTP mode

\`\`\`bash
MCP_TRANSPORT=http MCP_PORT=3100 npx -y @amber-pactline/mcp
\`\`\`

- \`GET /health\` — returns \`{ "ok": true, "tools": 11 }\`
- \`POST /mcp\` — MCP JSON-RPC endpoint
- Default port: 3100; override with \`MCP_PORT\`

## Available Tools

All tools are **read-only** and return a structured \`SpecialistResult\` envelope with:
- \`status\`: PASS | FAIL | UNKNOWN | ABSTAIN
- \`confidence\`: 0–1
- \`evidence\`: array of source citations
- \`result\`: tool-specific structured output

### 1. \`pactline_investigate\` — Investigate a late PO line

Why is it late, what do we actually know, what's missing? Reconciles the PO line's vendor commitment history (bi-temporal: when the vendor said it vs. when we learned it), flags stale/out-of-order/conflicting updates, computes the vendor's promise-vs-actual slip ratio, and cites possible delay causes stated in optional vendor emails.

**Use when:** Amber needs to understand why a PO line is delayed and what evidence exists.

**Returns:** Investigation envelope with vendor history, promise-actual comparison, delay hypotheses, and evidence citations.

### 2. \`pactline_prequalify_vendor\` — Pre-qualify a vendor

Score a supplier or installer using cited registry evidence. Official identity matches gate all ratings. Returns missing criteria and possible matches for human review.

**Use when:** Evaluating a new vendor or verifying an existing one against registry data.

**Returns:** Prequalification scorecard with identity match, criteria gaps, and possible matches.

### 3. \`pactline_level_quotes\` — Compare pump-package quotes

Compare registered quote PDFs using a common requirement scope. Returns cited inclusions and exclusions, documented cost allowances, landed estimates by currency, and draft RFIs for review.

**Use when:** Comparing multiple vendor quotes to ensure apples-to-apples comparison.

**Returns:** Quote leveling result with per-vendor line-item comparisons, allowances, and landed cost estimates.

### 4. \`pactline_forecast_lead_time\` — Forecast realistic lead-time range

When will it realistically arrive, as an honest range? Split-conformal p50/80%/95% intervals around a confirmed quote (shifted by the vendor's own slip history), or a verified market-report prior when there is no quote. Abstains instead of inventing a lead time; reports measured held-out coverage.

**Use when:** Need to project delivery dates with calibrated uncertainty intervals.

**Returns:** Lead-time forecast with p50/80%/95% percentiles, citation to source, and coverage statistics.

### 5. \`pactline_check_submittal\` — Check pump submittal against spec

Compare an approved requirement set revision and an exact pump configuration by ID. Supply linked evidence IDs to read parsed submittals. Reports deterministic checks, citations to both documents where available, missing or conflicting evidence, and an engineering recommendation.

**Use when:** Verifying a vendor submittal meets the approved engineering specification.

**Returns:** Compliance check with PASS/FAIL/UNKNOWN, field-by-field comparison, and recommendation.

### 6. \`pactline_verify_receipt\` — Verify delivered pumps

Is the pump that arrived the one we ordered and approved? Reads each unit's nameplate photos three times as untrusted data, keeps only fields every reading agreed on, and compares them field by field with the PO line and approved configuration. Returns MATCH/MISMATCH/UNKNOWN per field, ACCEPT/HOLD/REJECT per unit, and an overall receiving decision.

**Use when:** Inspecting received equipment and verifying it matches the approved PO.

**Returns:** Receipt verification with per-field comparison, unit-level decision, and receiving recommendation.

### 7. \`pactline_assess_delivery_risk\` — Assess delivery risk

Assess schedule impact for a PO line using the specified schedule revision and its active fulfillment links.

**Use when:** Evaluating whether a delay will affect project milestones or just consume float.

**Returns:** Delivery risk assessment with impact classification (NONE | FLOAT_ABSORBED | WARNING | CRITICAL) and schedule citations.

### 8. \`pactline_find_equivalents\` — Find equivalent pumps

Re-check recorded pump configurations against an approved requirement set and the requested duty and constraints. Reports cited fit, recorded offers, and affinity estimates for engineering review.

**Use when:** A vendor's selected pump isn't available and alternatives are needed.

**Returns:** Equivalent pump candidates with fit scores, offer history, and technical affinity estimates.

### 9. \`pactline_plan_recovery\` — Compare recovery plans

Evaluate cited recovery options against recorded requirements, offer validity, quantities and budget. Returns simulated schedule effects, a same-currency cost frontier and approval prerequisites for review.

**Use when:** Procurement incident is open and Amber needs to compare recovery strategies.

**Returns:** Recovery plan comparison with schedule simulations, cost frontier, and approval requirements.

### 10. \`pactline_get_incident\` — Get incident state

Returns the committed state of one incident: status, severity, owner, next review time, next action or blocker, quantities and version. Read-only. Use \`pactline_explain_decision\` for the reasoning trail.

**Use when:** Querying the current state of a procurement incident.

**Returns:** Incident state with status, owner, severity, and next-action context.

### 11. \`pactline_explain_decision\` — Explain operator decisions

Returns the plan and approval-request decisions the operator committed for one incident, newest first, plus the specialist tasks it raised (role, status, completion, and why any result went stale). Read-only.

**Use when:** Understanding the operator's reasoning trail for past decisions on an incident.

**Returns:** Decision history with plan/approval context and specialist task status.

## Environment Variables

| Variable | Purpose | Required |
| --- | --- | --- |
| \`DATABASE_URL\` | Neon Postgres connection for world-state tools (incident lookup, compliance, receiving) | No — tools degrade gracefully without it |
| \`OPENAI_API_KEY\` | Enables LLM-backed extraction (quote reading, nameplate OCR, submittal parsing) | No — tools return UNKNOWN/ABSTAIN without it |
| \`MCP_TRANSPORT\` | \`stdio\` (default) or \`http\` | No |
| \`MCP_PORT\` | HTTP port (default 3100) | No |
| \`MCP_AUTH_TOKEN\` | Bearer token for non-loopback binds | No |
| \`MCP_BIND_HOST\` | Bind address (default 127.0.0.1) | No |
| \`PACTLINE_DATA_DIR\` | Override packaged data directory (lead-time priors, quote fixtures) | No |
| \`PACTLINE_QUOTE_LEVELING_CATALOG\` | Path to quote-leveling catalog JSON | No |

## How Amber/Kaya navigates this package

For the Kaya AI Hackathon, Amber should use this MCP server as follows:

1. **Discovery:** Call \`tools/list\` to see all 11 available tools and their schemas.
2. **Investigation phase:** Start with \`pactline_investigate\` on a late PO line to understand the delay, then \`pactline_get_incident\` and \`pactline_explain_decision\` to review incident state and operator decisions.
3. **Vendor evaluation:** Use \`pactline_prequalify_vendor\` to score suppliers against registry evidence.
4. **Quote comparison:** Call \`pactline_level_quotes\` to compare multiple vendor quotes on a common scope, then \`pactline_forecast_lead_time\` to project realistic delivery ranges.
5. **Technical verification:** Use \`pactline_check_submittal\` to verify submittals against specs, and \`pactline_find_equivalents\` to find alternative pumps when needed.
6. **Receiving verification:** Call \`pactline_verify_receipt\` to compare nameplate photos against approved configurations.
7. **Recovery planning:** Use \`pactline_plan_recovery\` to compare recovery options with schedule and cost impact, and \`pactline_assess_delivery_risk\` to classify schedule impact.

All tools are idempotent and return structured JSON suitable for agent consumption. When evidence is missing or insufficient, tools report \`UNKNOWN\` or \`ABSTAIN\` instead of hallucinating — this is a core invariant.

## Repository

- **GitHub:** https://github.com/Anchal-T/Pactline
- **Homepage:** https://github.com/Anchal-T/Pactline#readme

## License

UNLICENSED
`,
);

console.log(`Packaged @amber-pactline/mcp -> ${out}`);
