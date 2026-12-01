import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ComplianceMatrix } from "@/components/compliance/compliance-matrix";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Compliance" };

export default function CompliancePage() {
  // Using pkg-pump-chw-001 as default
  return (
    <Screen route={APP_ROUTES[2]!}>
      <ComplianceMatrix packageId="pkg-pump-chw-001" />
    </Screen>
  );
}
