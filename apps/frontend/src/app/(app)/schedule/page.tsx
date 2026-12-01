import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ScheduleImpactView } from "@/components/schedule/schedule-impact";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Schedule" };

export default function SchedulePage() {
  // Using inc-demo-001 as default for now
  // In production, this would be selected from active incidents
  return (
    <Screen route={APP_ROUTES[1]!}>
      <ScheduleImpactView incidentId="inc-demo-001" />
    </Screen>
  );
}
