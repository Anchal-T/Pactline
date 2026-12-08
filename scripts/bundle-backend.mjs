// Bundles the backend entrypoints into plain Node ESM so the production image needs no node_modules, no tsx and no
// build step at runtime. The workspace packages export TypeScript source, so `tsc` output alone cannot run.
//
//   build/backend/dist/api.mjs       apps/api
//   build/backend/dist/worker.mjs    apps/worker
//   build/backend/dist/migrate.mjs   packages/db/scripts/cli.ts (usage: migrate.mjs migrate)
//   build/backend/migrations/        read by migrate.mjs relative to its own location (../migrations)
import { copyFileSync, cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "build", "backend");

rmSync(out, { recursive: true, force: true });

await build({
  entryPoints: {
    api: join(root, "apps/api/src/index.ts"),
    worker: join(root, "apps/worker/src/index.ts"),
    migrate: join(root, "packages/db/scripts/cli.ts"),
    mcp: join(root, "scripts", "mcp-backend-entry.ts"),
  },
  outdir: join(out, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  minify: true,
  splitting: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Some bundled CommonJS dependencies call require() on Node builtins.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  // Optional native addon that `pg` only loads when asked to.
  external: ["pg-native"],
  logLevel: "info",
});

const migrations = join(root, "packages/db/migrations");
const packagedMigrations = join(out, "migrations");
mkdirSync(packagedMigrations);
for (const file of readdirSync(migrations)) {
  if (file.endsWith(".sql")) copyFileSync(join(migrations, file), join(packagedMigrations, file));
}

for (const directory of ["fixtures/demo-events", "market-reports", "eval/lead-time"]) {
  cpSync(join(root, "data", directory), join(out, "data", directory), { recursive: true });
}
// The vendor commitment tracker's sandbox view reads the PO-line baseline from this file.
copyFileSync(join(root, "data", "fixtures", "equipment-packages.json"), join(out, "data", "fixtures", "equipment-packages.json"));
// The schedule impact view reads the baseline schedule from this file.
copyFileSync(join(root, "data", "fixtures", "project-schedule.json"), join(out, "data", "fixtures", "project-schedule.json"));
// The compliance matrix's sandbox path evaluates the public pump curves and schedule in this file.
mkdirSync(join(out, "data", "specs"), { recursive: true });
copyFileSync(join(root, "data", "specs", "pump-reference.json"), join(out, "data", "specs", "pump-reference.json"));

// MCP server data files
cpSync(join(root, "data", "fixtures", "quote-leveling.json"), join(out, "data", "fixtures", "quote-leveling.json"), { recursive: true });
cpSync(join(root, "data", "fixtures", "quotes"), join(out, "data", "fixtures", "quotes"), { recursive: true });
