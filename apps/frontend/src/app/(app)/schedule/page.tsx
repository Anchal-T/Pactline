import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ScheduleWorkspace } from "@/components/schedule/schedule-workspace";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Schedule" };

export default async function SchedulePage({ searchParams }: { searchParams: Promise<{ incident?: string | string[] }> }) {
  const { incident } = await searchParams;
  const requested = typeof incident === "string" && incident.length > 0 ? incident : undefined;
  return (
    <Screen route={APP_ROUTES[1]!}>
      <ScheduleWorkspace requestedIncidentId={requested} />
    </Screen>
  );
}
