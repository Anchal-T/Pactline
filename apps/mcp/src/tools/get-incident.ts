// pactline_get_incident — read-only projection of one incident row. Never mutates state.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfidenceSchema, SourceRefSchema, asId, type Confidence, type IncidentId, type SourceRef } from "@pactline/domain";
import { IncidentRepo, getDb } from "@pactline/db";
import { z } from "zod";

/** Reader for operator tools; undefined without DATABASE_URL so the tool reports the gap instead of guessing. */
export function optionalIncidentRepo(): IncidentRepo | undefined {
  return process.env.DATABASE_URL ? new IncidentRepo(getDb()) : undefined;
}

export function databaseRequiredResult(toolName: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `${toolName} needs the database: set DATABASE_URL to a Pactline Postgres instance.`,
      },
    ],
  };
}

/** Read surface the operator tools need; narrower than IncidentRepo so a fixture can stand in for it. */
export type IncidentReader = Pick<IncidentRepo, "getIncident" | "explainIncident">;

/** Citation for one committed world-store row, in the `pactline://<table>/<id>` form the specialists use. */
export function recordRef(table: string, id: string, title: string, retrievedAt: Date): SourceRef {
  return {
    ref_id: `${table}.${id}`,
    kind: "derived",
    uri: `pactline://${table}/${encodeURIComponent(id)}`,
    title,
    retrieved_at: retrievedAt.toISOString(),
    locator: {},
    excerpt: "",
    trust_tier: "derived",
  };
}

/** Operator read tools report committed rows verbatim, so the answer is exactly as certain as the database. */
export function recordReadConfidence(reason: string): Confidence {
  return { score: 1, method: "deterministic", tier: "CERTAIN", evidence_coverage: 1, reason };
}

/** Fields every operator read tool adds beside its payload, so its output carries confidence and citations. */
export const recordReadShape = {
  confidence: ConfidenceSchema,
  evidence: z.array(SourceRefSchema),
};

export const IncidentViewSchema = z.object({
  incident_id: z.string(),
  project_id: z.string(),
  package_id: z.string(),
  material_need_id: z.string(),
  po_line_id: z.string().nullable(),
  status: z.string(),
  severity: z.string(),
  owner: z.string().nullable(),
  next_action: z.string().nullable(),
  blocker: z.string().nullable(),
  next_review_at: z.string().nullable(),
  required_qty: z.string(),
  accepted_qty: z.string(),
  schedule_disposition: z.string().nullable(),
  waiver_approval_id: z.string().nullable(),
  /** Optimistic-lock revision of the incident row; bumps on every committed transition. */
  version: z.number().int(),
  follow_ups: z.number().int(),
  review_failures: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: z.string().nullable(),
});

export function registerGetIncidentTool(
  server: McpServer,
  deps: () => IncidentReader | undefined = optionalIncidentRepo,
  now: () => Date = () => new Date(),
): void {
  server.registerTool(
    "pactline_get_incident",
    {
      title: "Get one incident's current state",
      description:
        "Returns the committed state of one incident: status, severity, owner, next review time, next action or blocker, " +
        "quantities and version, with a citation to the incident row. Read-only. Use pactline_explain_decision for the reasoning trail.",
      inputSchema: { incident_id: z.string().min(1) },
      outputSchema: { incident: IncidentViewSchema, ...recordReadShape },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ incident_id }) => {
      const repo = deps();
      if (!repo) return databaseRequiredResult("pactline_get_incident");
      const row = await repo.getIncident(asId<IncidentId>(incident_id));
      if (!row) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Incident ${incident_id} was not found.` }],
        };
      }
      const incident = {
        incident_id: row.id,
        project_id: row.projectId,
        package_id: row.packageId,
        material_need_id: row.materialNeedId,
        po_line_id: row.poLineId ?? null,
        status: row.status,
        severity: row.severity,
        owner: row.owner ?? null,
        next_action: row.nextAction ?? null,
        blocker: row.blocker ?? null,
        next_review_at: row.nextReviewAt?.toISOString() ?? null,
        required_qty: row.requiredQty,
        accepted_qty: row.acceptedQty,
        schedule_disposition: row.scheduleDisposition ?? null,
        waiver_approval_id: row.waiverApprovalId ?? null,
        version: row.version,
        follow_ups: row.followUps,
        review_failures: row.reviewFailures,
        created_at: row.createdAt.toISOString(),
        updated_at: row.updatedAt.toISOString(),
        closed_at: row.closedAt?.toISOString() ?? null,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: `Incident ${incident.incident_id}: ${incident.status}, severity ${incident.severity}, owner ${incident.owner ?? "unassigned"}.`,
          },
        ],
        structuredContent: {
          incident,
          confidence: recordReadConfidence(`Read from the committed incident row at version ${incident.version}; nothing is inferred.`),
          evidence: [recordRef("incidents", incident.incident_id, `Incident ${incident.incident_id}`, now())],
        },
      };
    },
  );
}
