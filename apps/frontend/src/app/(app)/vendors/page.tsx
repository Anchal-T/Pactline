import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { CommitmentTracker } from "@/components/vendors/commitment-tracker";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Vendors" };

export default function VendorsPage() {
  return (
    <Screen route={APP_ROUTES.find((r) => r.href === "/vendors")!}>
      <CommitmentTracker />
    </Screen>
  );
}
