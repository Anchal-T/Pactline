import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ApprovalsView } from "@/components/approvals/approvals-view";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Approvals" };

export default function ApprovalsPage() {
  return (
    <Screen route={APP_ROUTES[3]!}>
      <ApprovalsView />
    </Screen>
  );
}
