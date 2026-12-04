import type { Metadata } from "next";
import { Screen } from "@/components/app/screen";
import { ScorecardEmpty, ScorecardView } from "@/components/eval/scorecard-view";
import { APP_ROUTES } from "@/lib/nav";
import { loadScorecard } from "@/lib/scorecard";

export const metadata: Metadata = { title: "Evaluation" };
// Read the scorecard on every request, so a fresh `pnpm eval` shows up without a rebuild.
export const dynamic = "force-dynamic";

const route = APP_ROUTES.find((r) => r.href === "/eval")!;

export default function EvalPage() {
  const load = loadScorecard();
  return <Screen route={route}>{load.state === "ok" ? <ScorecardView load={load} /> : <ScorecardEmpty load={load} />}</Screen>;
}
