import { eq } from "drizzle-orm";
import type { DB } from "../client.js";
import { domainEvents, incidentAuditEvents, incidents, specialistTasks } from "../schema/index.js";

export interface RuntimeAuditEntry {
  at: Date;
  worker: string;
  kind: string;
  subject_id: string;
  detail: string;
}

/** Persists runtime audit facts against their owning incident; uncorrelated audit cannot be silently discarded. */
export class PostgresRuntimeAuditSink {
  constructor(private readonly db: DB) {}

  async record(entry: RuntimeAuditEntry): Promise<void> {
    let incidentId: string | undefined = (await this.db.select({ id: incidents.id }).from(incidents)
      .where(eq(incidents.id, entry.subject_id)).limit(1))[0]?.id;
    if (!incidentId) incidentId = (await this.db.select({ incidentId: specialistTasks.incidentId }).from(specialistTasks)
      .where(eq(specialistTasks.taskId, entry.subject_id)).limit(1))[0]?.incidentId ?? undefined;
    if (!incidentId) {
      const [event] = await this.db.select({ eventId: domainEvents.eventId }).from(domainEvents)
        .where(eq(domainEvents.eventId, entry.subject_id)).limit(1);
      if (event) incidentId = (await this.db.select({ id: incidents.id }).from(incidents)
        .where(eq(incidents.triggerEventId, event.eventId)).limit(1))[0]?.id;
    }
    if (!incidentId) throw new Error(`Cannot persist ${entry.kind} audit for uncorrelated subject ${entry.subject_id}`);
    await this.db.insert(incidentAuditEvents).values({
      incidentId,
      eventType: `RUNTIME_${entry.kind}`,
      actor: entry.worker,
      reason: entry.detail,
      metadata: { subject_id: entry.subject_id },
      occurredAt: entry.at,
    });
  }
}
