"use client";

import { useState } from "react";
import { ApprovalQueue } from "./approval-queue";
import { InvalidatedApprovals } from "./invalidated-approvals";

/** The decidable queue, then everything that can no longer authorize its action; a decision re-reads both. */
export function ApprovalsView() {
  const [refreshKey, setRefreshKey] = useState(0);
  return (
    <div className="grid gap-12">
      <section aria-labelledby="pending-heading" className="grid gap-4">
        <h2 id="pending-heading" className="font-display text-[1.6rem] leading-tight text-ink">
          Awaiting decision
        </h2>
        <ApprovalQueue onDecided={() => setRefreshKey((k) => k + 1)} />
      </section>
      <div aria-hidden className="h-px bg-line" />
      <InvalidatedApprovals refreshKey={refreshKey} />
    </div>
  );
}
