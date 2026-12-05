// pactline_explain_decision — read-only trail of the operator's recorded decisions and specialist tasks for one incident.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { asId, type IncidentId } from "@pactline/domain";
import type { IncidentRepo } from "@pactline/db";
import { z } from "zod";
import { databaseRequiredResult, optionalIncidentRepo } from "./get-incident.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const DecisionSchema = z.object({
  record_id: z.string(),
  kind: z.string(),
  recorded_at: z.string(),
  body: z.record(z.string(), z.unknown()),
});

const TaskSchema = z.object({
  task_id: z.string(),
  role: z.string(),
  objective: z.string(),
  status: z.string(),
  attempt_count: z.number().int(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
  /** Set on STALE tasks: the revision drift that made the result unexecutable. */
  stale_reason: z.string().nullable(),
});

export function registerExplainDecisionTool(server: McpServer, deps: () => IncidentRepo | undefined = optionalIncidentRepo): void {
  server.registerTool(
    "pactline_explain_decision",
    {
      title: "Explain the operator's recorded decisions for an incident",
      description:
        "Returns the plan and approval-request decisions the operator committed for one incident, newest first, " +
        "plus the specialist tasks it raised (role, status, completion, and why any result went stale). Read-only.",
      inputSchema: {
        incident_id: z.string().min(1),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
      },
      outputSchema: {
        incident_id: z.string(),
        decisions: z.array(DecisionSchema),
        tasks: z.array(TaskSchema),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ incident_id, limit }) => {
      const repo = deps();
      if (!repo) return databaseRequiredResult("pactline_explain_decision");
      const id = asId<IncidentId>(incident_id);
      const incident = await repo.getIncident(id);
      if (!incident) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Incident ${incident_id} was not found.` }],
        };
      }
      const trail = await repo.explainIncident(id, limit ?? DEFAULT_LIMIT);
      const decisions = trail.decisions.map((d) => ({
        record_id: d.recordId,
        kind: d.kind,
        recorded_at: d.recordedAt.toISOString(),
        body: d.body,
      }));
      const tasks = trail.tasks.map((t) => ({
        task_id: t.taskId,
        role: t.role,
        objective: t.objective,
        status: t.status,
        attempt_count: t.attemptCount,
        created_at: t.createdAt.toISOString(),
        completed_at: t.completedAt?.toISOString() ?? null,
        stale_reason: t.status === "STALE" ? (t.error ?? null) : null,
      }));
      const structuredContent = { incident_id, decisions, tasks };
      return {
        content: [
          {
            type: "text" as const,
            text: `Incident ${incident_id}: ${decisions.length} recorded decision(s), ${tasks.length} specialist task(s).`,
          },
        ],
        structuredContent,
      };
    },
  );
}
