import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ReceivingCheck } from "@/components/receiving/receiving-check";
import { APP_ROUTES } from "@/lib/nav";

export const metadata: Metadata = { title: "Receiving" };

export default function ReceivingPage() {
  return (
    <Screen route={APP_ROUTES.find((route) => route.href === "/receiving")!}>
      <ReceivingCheck />
    </Screen>
  );
}
