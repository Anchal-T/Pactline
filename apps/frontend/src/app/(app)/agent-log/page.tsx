import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ActivityLog } from "@/components/agent-log/activity-log";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Agent Log" };

export default function AgentLogPage() {
  return (
    <Screen route={APP_ROUTES[4]!}>
      <ActivityLog />
    </Screen>
  );
}
