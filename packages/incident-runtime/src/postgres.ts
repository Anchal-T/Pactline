import {
  PostgresEventStore, PostgresGatewayStore, PostgresIncidentQueue, PostgresPipelineWorld, WorldStore,
  PostgresReceiptReader, PostgresRuntimeAuditSink, PostgresTaskQueue, type DB,
} from "@pactline/db";
import { ExecutionGateway, type ExternalAdapter, type PolicyConfig } from "@pactline/execution-gateway";
import {
  createWorldStoreComplianceLoader, loadDeliveryRiskSnapshot, loadLeadTimeData, worldStoreInvestigationSource, type LeadTimeData,
} from "@pactline/agent-workers";
import type { ModelUsage, OperatorDeciderOptions, OperatorTurnResult } from "@pactline/agent-workers";
import type { Clock, SchedulerPolicy } from "./incident-runtime.js";
import { IncidentRuntime, DEFAULT_SCHEDULER_POLICY } from "./incident-runtime.js";
import { operatorDecider, specialistRunner, type SpecialistRegistry } from "./pipeline.js";
import { liveSpecialists } from "./live-specialists.js";
import type { AuditSink } from "./ports.js";

export interface PostgresIncidentRuntimeOptions {
  readonly db: DB;
  readonly clock: Clock;
  /** Unique for each process instance; shared values cause workers to share ownership identity. */
  readonly workerId: string;
  /** Adapter capabilities remain outside specialist workers. */
  readonly adapter: ExternalAdapter;
  /** Optional replacement for the incident-linked Postgres audit sink. */
  readonly audit?: AuditSink;
  /** No outbound recipients are allowed unless configured here. */
  readonly gatewayPolicy?: Partial<PolicyConfig>;
  /** Omit for deterministic offline decisions. */
  readonly operator?: Pick<OperatorDeciderOptions, "invoker" | "modelConfig">;
  /** Optional recorded lead-time priors/calibration; defaults to repository data when omitted. */
  readonly leadTimeData?: LeadTimeData;
  /** Specialist runners are read-only and have no gateway/adapter dependency. */
  readonly specialistRegistry?: SpecialistRegistry;
  readonly onTurn?: (turn: OperatorTurnResult, usage: ModelUsage | null) => void;
  readonly schedulerPolicy?: Partial<SchedulerPolicy>;
}

/**
 * Compose the durable worker runtime over one Postgres handle. No event trigger is installed: authenticated API
 * ingestion owns propagation/opening, while the worker handles incident, task and receipt ticks.
 */
export function createPostgresIncidentRuntime(options: PostgresIncidentRuntimeOptions) {
  if (!options.workerId.trim()) throw new Error("workerId must be non-empty");
  const { db, clock } = options;
  const eventStore = new PostgresEventStore(db, () => clock.now());
  const incidents = new PostgresIncidentQueue(db);
  const tasks = new PostgresTaskQueue(db);
  const receipts = new PostgresReceiptReader(db);
  const gateway = new ExecutionGateway({
    store: new PostgresGatewayStore(db, () => clock.now()),
    adapter: options.adapter,
    clock: () => clock.now(),
    policy: { allowedRecipients: [], ...options.gatewayPolicy },
  });
  const sourceWorld = new WorldStore(db, () => clock.now());
  const investigationSource = worldStoreInvestigationSource(sourceWorld.procurement);
  const defaults = liveSpecialists({
    now: () => clock.now(),
    deliveryRisk: { snapshot: (input) => loadDeliveryRiskSnapshot(input, db) },
    investigation: { source: investigationSource },
    // Deterministic S3 (no extraction model). Its COMPLETED results are recorded as compliance_findings (ANC-97).
    compliance: { load: createWorldStoreComplianceLoader(() => sourceWorld.engineering) },
    leadTime: { data: options.leadTimeData ?? loadLeadTimeData(), history: investigationSource },
  });
  const registry = { ...defaults, ...options.specialistRegistry };
  const world = new PostgresPipelineWorld(db);
  const runtime = new IncidentRuntime(clock, eventStore, {
    workerId: options.workerId,
    incidents,
    tasks,
    outbox: gateway,
    receipts,
    audit: options.audit ?? new PostgresRuntimeAuditSink(db),
    decide: operatorDecider({ operator: options.operator ?? {}, clock, world, registry, tasks, receipts, incidents, onTurn: options.onTurn }),
    runTask: specialistRunner(registry),
    policy: { ...DEFAULT_SCHEDULER_POLICY, ...options.schedulerPolicy },
  });
  return { runtime, gateway, eventStore, incidents, tasks, receipts, world, registry } as const;
}

export { PostgresPipelineWorld } from "@pactline/db";
export { recordPackageCompliance, type ComplianceSweepRepo, type ComplianceSweepResult } from "./compliance-sweep.js";
