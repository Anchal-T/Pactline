import type { TickTargets } from "./supervisor.js";

/**
 * The composition root for the always-on ticks: the IncidentRuntime wired to Postgres stores, the gateway and the
 * specialist registry.
 *
 * Returns null until that wiring exists. It needs the Postgres-backed PipelineWorld and incident opener (ANC-53,
 * unchecked in docs/checklist.md 5B); the stores, gateway and specialists it also needs are already merged. The
 * worker then runs its loops over no-op ticks and says so at startup. When ANC-53 lands, build the runtime here and
 * return it; the supervisor, health check, shutdown and deployment need no change.
 */
export async function createRuntime(): Promise<TickTargets | null> {
  return null;
}
