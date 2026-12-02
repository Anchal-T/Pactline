import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  NamedVendorSchema,
  PrequalifyVendorInputSchema,
  PrequalScorecardSchema,
  VendorRegistryCacheSchema,
  prequalifyVendor,
  type PrequalifyVendorDeps,
} from "@pactline/agent-workers";
import { ProcurementRepo, getDb } from "@pactline/db";
import { asId, specialistEnvelopeShape, type VendorId } from "@pactline/domain";

export function registerPrequalifyVendorTool(server: McpServer, deps: PrequalifyVendorDeps): void {
  server.registerTool("pactline_prequalify_vendor", {
    title: "Pre-qualify a vendor against cached registry records",
    description: "Score a supplier or installer using cited registry evidence. Official identity matches gate all ratings. Returns missing criteria and possible matches for human review.",
    inputSchema: PrequalifyVendorInputSchema.shape,
    outputSchema: specialistEnvelopeShape(PrequalScorecardSchema),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => {
    const result = await prequalifyVendor(args, deps);
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });
}

export function vendorPrequalificationDeps(cachePath: string | undefined): PrequalifyVendorDeps {
  return {
    registry: cachePath ? VendorRegistryCacheSchema.parse(JSON.parse(readFileSync(cachePath, "utf8"))) : [],
    now: () => new Date(),
    async getVendorIdentity(vendorId) {
      if (!process.env.DATABASE_URL) return null;
      const vendor = await new ProcurementRepo(getDb()).getVendor(asId<VendorId>(vendorId));
      if (!vendor) return null;
      const identity = { name: vendor.name };
      const fields = Object.entries(NamedVendorSchema.shape).filter(([key]) => key !== "name");
      for (const [key, schema] of fields) {
        const value = schema.safeParse(vendor.metadata[key]);
        if (value.success && value.data) Object.assign(identity, { [key]: value.data });
      }
      return identity;
    },
  };
}
