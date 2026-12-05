import type { Metadata } from "next";
import { APP_ROUTES } from "@/lib/nav";
import { Screen } from "@/components/app/screen";
import { GuidedDemo } from "@/components/demo/guided-demo";

export const metadata: Metadata = { title: "Guided demo" };

export default function DemoPage() {
  return (
    <Screen route={APP_ROUTES[6]!}>
      <GuidedDemo />
    </Screen>
  );
}
