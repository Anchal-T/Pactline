import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { IncidentList } from "@/components/incidents/incident-list";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Dashboard" };

export default function DashboardPage() {
  return (
    <Screen route={APP_ROUTES[0]!}>
      <IncidentList />
    </Screen>
  );
}
