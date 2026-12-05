import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { loadLeadTimeData, loadModelConfig } from "@pactline/agent-workers";
import type { DB } from "@pactline/db";
import { SandboxExternalAdapter } from "@pactline/execution-gateway";
import { RealClock } from "@pactline/incident-runtime";
import { createPostgresIncidentRuntime } from "@pactline/incident-runtime/postgres";

const bundledData = new URL("../data/", import.meta.url);

export function createRuntime(db: DB) {
  const modelConfig = process.env.OPENAI_API_KEY
    ? { ...loadModelConfig().operator, timeout: 20_000, maxRetries: 1 }
    : undefined;
  const { runtime } = createPostgresIncidentRuntime({
    db,
    clock: new RealClock(),
    workerId: `${hostname()}:${randomUUID()}`,
    // A process restart loses the simulated adapter's records. Unknown writes need reconciliation by a human.
    adapter: new SandboxExternalAdapter({ reconcileFails: true }),
    gatewayPolicy: { allowedRecipients: ["demo-pump-supplier@example.invalid"] },
    operator: { modelConfig },
    schedulerPolicy: { batchSize: 4 },
    onTurn(_turn, usage) {
      if (!usage) return;
      const { model, ms, tokens_in, tokens_out } = usage;
      console.log(JSON.stringify({ event: "operator_model_usage", model, ms, tokens_in, tokens_out }));
    },
    leadTimeData: loadLeadTimeData(existsSync(bundledData) ? fileURLToPath(bundledData) : undefined),
  });
  return runtime;
}
