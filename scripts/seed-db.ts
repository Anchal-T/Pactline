#!/usr/bin/env tsx
import { config as loadEnv } from "dotenv";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Get the workspace root (2 levels up from scripts/)
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Load .env file from workspace root
loadEnv({ path: join(ROOT, ".env") });

async function main() {
  const { connect, migrate, seed } = await import("@pactline/db");
  
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  
  if (!url) {
    console.error("Error: DATABASE_URL or DATABASE_URL_UNPOOLED must be set");
    process.exit(1);
  }

  console.log("Connecting to database...");
  const dbHandle = await connect({ url });

  try {
    console.log("Running migrations...");
    const applied = await migrate(dbHandle.pool);
    console.log(`Applied ${applied.length} migrations:`, applied);

    console.log("\nSeeding database...");
    const summary = await seed(dbHandle.db, ROOT, { sampleIncidents: true });
    
    // ANC-97: record S3's deterministic verdicts for the seeded pump configurations, so the compliance screen has
    // candidate columns. A repeated seed adds nothing unless the verdicts or their citations changed (ANC-101).
    const { EngineeringRepo } = await import("@pactline/db");
    const { recordPackageCompliance } = await import("../packages/incident-runtime/src/compliance-sweep.js");
    const compliance = await recordPackageCompliance(new EngineeringRepo(dbHandle.db), summary.requirementPackage, () => new Date());
    const recorded = compliance.configurations.reduce((sum, c) => sum + c.recorded, 0);

    console.log("\n✅ Seed completed successfully!");
    console.log("────────────────────────────────");
    console.log(`Project:         ${summary.project}`);
    console.log(`Schedule:        ${summary.scheduleRevision}`);
    console.log(`PO Lines:        ${summary.poLines}`);
    console.log(`Configurations:  ${summary.productConfigurations}`);
    console.log(`Requirements:    ${summary.requirementSet}`);
    console.log(`Documents:       ${summary.documents}`);
    console.log(`Compliance:      ${recorded} finding(s) recorded for ${compliance.configurations.length} configuration(s)`);
    console.log(`Incidents:       ${summary.incidents}`);
    console.log("────────────────────────────────");
  } finally {
    await dbHandle.close();
  }
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
