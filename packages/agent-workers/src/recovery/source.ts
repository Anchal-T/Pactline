import type { WorldStore } from "@pactline/db";
import { asId, SourceRefSchema, type ActivityId, type EvidenceSourceId, type IncidentId, type MaterialNeedId, type OfferId, type PackageId, type POLineId, type ProductConfigId, type ProjectId, type RequirementSetId, type ScheduleRevisionId, type SourceRef } from "@pactline/domain";
import { computeSchedule, ScheduleError, WEEKDAYS } from "@pactline/schedule-engine";
import { z } from "zod";
import { RecordedRecoveryEstimateSchema, type RecoverySchedule, type RecoverySource } from "./types.js";

const date = z.string().date();
const supplyTypes = new Set(["PROCUREMENT", "FABRICATION", "INSPECTION"]);
const calendarSchema = z.object({
  workingWeekdays: z.array(z.enum(WEEKDAYS)).min(1),
  holidays: z.array(date),
});
const constraintSchema = z.array(z.object({
  type: z.literal("START_NO_EARLIER_THAN"),
  activityId: z.string().min(1).transform(asId<ActivityId>),
  date,
}));
const durationSchema = z.object({
  type: z.enum(["DETERMINISTIC", "PERT", "TRIANGULAR"]),
  optimistic: z.number().finite().nonnegative(),
  mostLikely: z.number().finite().nonnegative(),
  pessimistic: z.number().finite().nonnegative(),
}).refine((value) => value.optimistic <= value.mostLikely && value.mostLikely <= value.pessimistic);

export function worldStoreRecoverySource(world: Pick<WorldStore, "incidents" | "procurement" | "engineering" | "schedule">): RecoverySource {
  const { incidents, procurement, engineering, schedule } = world;
  type Revision = NonNullable<Awaited<ReturnType<typeof schedule.getScheduleRevision>>>;

  async function readSchedule(revision: Revision): Promise<RecoverySchedule | null> {
    const id = asId<ScheduleRevisionId>(revision.id);
    const [activities, dependencies] = await Promise.all([schedule.listActivities(id), schedule.listDependencies(id)]);
    const calendar = calendarSchema.safeParse(revision.calendar);
    const constraints = constraintSchema.safeParse(revision.constraints);
    // The CPM engine currently supports finish-to-start links only.
    if (!calendar.success || !constraints.success || !date.safeParse(revision.startDate).success
      || !activities.length || dependencies.some((row) => row.type !== "FS")) return null;

    return {
      revision: revision.id,
      network: {
        startDate: revision.startDate,
        calendar: calendar.data,
        constraints: constraints.data,
        activities: activities.map((row) => ({ id: asId<ActivityId>(row.activityId), durationWorkdays: row.durationWorkdays })),
        dependencies: dependencies.map((row) => ({
          predecessorId: asId<ActivityId>(row.predecessorId),
          successorId: asId<ActivityId>(row.successorId),
          lagWorkdays: row.lagWorkdays,
        })),
      },
      forecasts: activities.flatMap((row) => !row.actualFinish && row.forecastFinish
        ? [{ activityId: asId<ActivityId>(row.activityId), date: row.forecastFinish }] : []),
      actualFinishes: activities.flatMap((row) => row.actualFinish
        ? [{ activityId: asId<ActivityId>(row.activityId), date: row.actualFinish }] : []),
      distributions: activities.flatMap((row) => {
        const value = durationSchema.safeParse(row.metadata.duration_distribution);
        if (!value.success || row.actualFinish) return [];
        const duration = value.data;
        const type = duration.optimistic === duration.pessimistic ? "DETERMINISTIC" : duration.type;
        return [{ ...duration, type, activityId: asId<ActivityId>(row.activityId) }];
      }),
      deliveryActivityIds: activities.filter((row) => row.type === "DELIVERY").map((row) => asId<ActivityId>(row.activityId)),
      supplyActivityIds: activities.filter((row) => supplyTypes.has(row.type)).map((row) => asId<ActivityId>(row.activityId)),
    };
  }

  return {
    async getContext(id) {
      const incident = await incidents.getIncident(asId<IncidentId>(id));
      if (!incident || incident.status === "CLOSED") return null;
      const projectId = asId<ProjectId>(incident.projectId);
      const needId = asId<MaterialNeedId>(incident.materialNeedId);
      const originalLineId = incident.poLineId ? asId<POLineId>(incident.poLineId) : null;
      const [project, need, baselineRevision, currentRevision, original, acceptedOnOriginal, requirementSet] = await Promise.all([
        schedule.getProject(projectId),
        procurement.getMaterialNeed(needId),
        schedule.getScheduleRevision(projectId, "BASELINE"),
        schedule.getScheduleRevision(projectId, "CURRENT"),
        originalLineId ? procurement.getPoLineWithAllocations(originalLineId) : null,
        originalLineId ? procurement.getAcceptedQuantityForNeed(originalLineId, needId) : 0,
        engineering.getActiveRequirementSet(asId<PackageId>(incident.packageId)),
      ]);
      if (!project || !need || !baselineRevision || need.packageId !== incident.packageId || need.projectId !== projectId) return null;
      const baseline = await readSchedule(baselineRevision);
      const current = currentRevision ? await readSchedule(currentRevision) : baseline;
      if (!current || !baseline || !date.safeParse(need.requiredUsableDate).success) return null;
      let targetDate: string;
      try {
        new Intl.DateTimeFormat("en", { timeZone: project.timezone });
        targetDate = computeSchedule(baseline.network).projectFinish;
      } catch (error) {
        if (error instanceof ScheduleError || error instanceof RangeError) return null;
        throw error;
      }
      const line = original?.line;
      const allocated = original?.allocations.filter((row) => row.materialNeedId === need.id && row.status === "ACTIVE")
        .reduce((quantity, row) => quantity + Number(row.quantity), 0) ?? 0;
      return {
        projectId,
        packageId: incident.packageId,
        timezone: project.timezone,
        incidentVersion: incident.version,
        requirementSet: requirementSet ? { id: requirementSet.id, revision: requirementSet.revision } : null,
        schedule: current,
        targetDate,
        needActivityId: asId<ActivityId>(need.activityId),
        requiredUsableDate: need.requiredUsableDate,
        readinessBufferDays: need.readinessBufferDays,
        requiredQuantity: Number(incident.requiredQty),
        acceptedQuantity: Number(incident.acceptedQty),
        original: line && line.packageId === incident.packageId ? {
          poLineId: line.id,
          version: line.version,
          configId: line.productConfigId,
          forecastArrival: line.currentForecastArrivalDate ?? line.contractualArrivalDate,
          availableQuantity: Math.max(0, allocated - acceptedOnOriginal),
        } : null,
      };
    },
    async getOffer(context, id) {
      const offer = await engineering.getSupplierOffer(asId<OfferId>(id));
      if (!offer || offer.projectId !== context.projectId) return null;
      const configurationId = asId<ProductConfigId>(offer.productConfigId);
      const setId = context.requirementSet ? asId<RequirementSetId>(context.requirementSet.id) : null;
      const [configuration, requirements, findings] = await Promise.all([
        engineering.getProductConfiguration(configurationId),
        setId ? engineering.listRequirements(setId) : [],
        setId ? engineering.listComplianceFindings({ productConfigId: configurationId, requirementSetId: setId, limit: 500 }) : [],
      ]);
      if (!configuration) return null;
      const failedRequirements: string[] = [];
      const unknownRequirements: string[] = [];
      const applicable = findings.filter((finding) => finding.requirementSetRevision === context.requirementSet?.revision
        && finding.productConfigRevision === configuration.revision);
      const mandatory = requirements.filter((requirement) => requirement.mandatory);
      const complianceSources: SourceRef[] = [];
      if (!context.requirementSet || !mandatory.length) unknownRequirements.push("current mandatory requirements");
      for (const requirement of mandatory) {
        // The repository returns findings newest first, including superseded decisions.
        const row = applicable.find((finding) => finding.requirementId === requirement.id);
        if (row) complianceSources.push({
          ref_id: "compliance." + row.id, kind: "derived",
          uri: "pactline://compliance_findings/" + encodeURIComponent(row.id),
          title: "Recorded mandatory check " + requirement.code,
          retrieved_at: row.createdAt.toISOString(), locator: {}, excerpt: "", trust_tier: "derived",
        });
        if (row?.result === "FAIL") failedRequirements.push(requirement.code);
        else if (!row || (row.result !== "PASS" && row.result !== "NOT_APPLICABLE") || !row.evidenceRefs.length) {
          unknownRequirements.push(requirement.code);
        }
      }
      return {
        offerId: offer.id, configId: configuration.id, configRevision: configuration.revision,
        revision: offer.revision, quantity: Number(offer.quantity),
        arrivalDate: date.safeParse(offer.quotedArrivalDate).success ? offer.quotedArrivalDate : null,
        quotedAt: offer.quotedAt.toISOString(), expiresAt: offer.expiresAt.toISOString(),
        failedRequirements, unknownRequirements, complianceSources,
        source: {
          ref_id: "offer." + offer.id + "." + offer.revision,
          kind: "derived",
          uri: offer.evidenceRef,
          title: "Recorded supplier offer " + offer.id,
          retrieved_at: offer.quotedAt.toISOString(),
          expires_at: offer.expiresAt.toISOString(),
          locator: {},
          excerpt: "",
          trust_tier: "derived",
        },
      };
    },
    async getScenario(context, revision) {
      const row = await schedule.getScheduleRevisionById(asId<ProjectId>(context.projectId), asId<ScheduleRevisionId>(revision));
      return row?.kind === "SCENARIO" ? readSchedule(row) : null;
    },
    async getEstimate(referenceId) {
      const row = await engineering.getEvidenceSource(asId<EvidenceSourceId>(referenceId));
      if (!row) return null;
      const estimate = RecordedRecoveryEstimateSchema.safeParse(row.metadata?.recovery_estimate);
      const source = SourceRefSchema.safeParse({
        ref_id: row.id, kind: row.kind, uri: row.uri, title: row.title ?? row.documentName,
        publisher: row.publisher ?? undefined, retrieved_at: row.retrievedAt?.toISOString(), expires_at: row.expiresAt?.toISOString(),
        content_hash: row.contentHash ? `sha256:${row.contentHash.replace(/^sha256:/, "")}` : undefined,
        locator: row.locator ?? {}, excerpt: row.metadata?.excerpt, trust_tier: row.trustTier,
      });
      return estimate.success && source.success && source.data.excerpt.trim()
        ? { ...estimate.data, source: source.data } : null;
    },
  };
}
