"use client";

import { useMemo } from "react";
import { 
  ArrowUpRight, 
  Detective, 
  FileText, 
  CheckSquare, 
  Package, 
  ListChecks,
  Circle,
  CheckCircle,
  WarningCircle
} from "@phosphor-icons/react";
import type { IncidentTimelineEntry, ConfidenceTier } from "@/types/incident";
import { cn } from "@/lib/utils";

const ENTRY_TYPE_CONFIG = {
  event: { icon: Circle, label: "Event", color: "text-sage" },
  delegation: { icon: Detective, label: "Delegation", color: "text-brand" },
  finding: { icon: FileText, label: "Finding", color: "text-olive" },
  approval: { icon: CheckSquare, label: "Approval", color: "text-pass" },
  receipt: { icon: Package, label: "Receipt", color: "text-moss" },
  plan_step: { icon: ListChecks, label: "Plan step", color: "text-brand" },
};

const CONFIDENCE_CONFIG: Record<ConfidenceTier, { icon: typeof CheckCircle; color: string; label: string }> = {
  HIGH: { icon: CheckCircle, color: "text-pass", label: "High confidence" },
  MEDIUM: { icon: WarningCircle, color: "text-unknown", label: "Medium confidence" },
  LOW: { icon: WarningCircle, color: "text-fail", label: "Low confidence" },
  ABSTAINED: { icon: WarningCircle, color: "text-ink-3", label: "Abstained" },
};

function TimelineEntry({ entry, isLast }: { entry: IncidentTimelineEntry; isLast: boolean }) {
  const config = ENTRY_TYPE_CONFIG[entry.type];
  const EntryIcon = config.icon;
  
  const confidence = entry.confidence ? CONFIDENCE_CONFIG[entry.confidence] : null;

  const timestamp = useMemo(() => {
    const date = new Date(entry.timestamp);
    return {
      date: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      time: date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }),
    };
  }, [entry.timestamp]);

  return (
    <div className="relative grid gap-3 pb-8 last:pb-0">
      {/* Timeline line */}
      {!isLast && (
        <div
          className="absolute left-[1.125rem] top-10 bottom-0 w-px bg-gradient-to-b from-line-strong to-transparent"
          aria-hidden="true"
        />
      )}

      {/* Icon */}
      <div className="relative z-10 flex items-start gap-4">
        <div
          className={cn(
            "grid size-9 shrink-0 place-items-center rounded-full bg-surface ring-1 ring-inset",
            "ring-line-strong",
            config.color
          )}
        >
          <EntryIcon size={18} weight="regular" />
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0 pt-1">
          <div className="flex items-start justify-between gap-3 mb-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[0.8125rem] font-medium text-ink">{config.label}</span>
              <span className="t-mono text-ink-3">{timestamp.time}</span>
              <span className="text-[0.8125rem] text-ink-3">{timestamp.date}</span>
            </div>

            {confidence && (
              <div
                className={cn(
                  "flex items-center gap-1.5 text-[0.75rem] rounded-full px-2 py-0.5",
                  confidence.color,
                  "bg-surface-2/50"
                )}
                title={confidence.label}
              >
                <confidence.icon size={12} weight="fill" />
                {entry.confidence}
              </div>
            )}
          </div>

          <p className="t-body text-[0.9375rem] leading-relaxed mb-2">{entry.summary}</p>

          {entry.confidence_reason && (
            <p className="text-[0.8125rem] text-ink-3 italic mb-2">{entry.confidence_reason}</p>
          )}

          {entry.source_link && (
            <a
              href={entry.source_link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-[0.8125rem] text-brand underline decoration-line-strong underline-offset-4 transition-colors duration-200 hover:decoration-brand"
            >
              View source
              <ArrowUpRight size={12} weight="bold" />
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

export function IncidentTimeline({ entries }: { entries: readonly IncidentTimelineEntry[] }) {
  if (entries.length === 0) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <p className="t-body text-center text-ink-2">No timeline entries yet</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="glass rounded-[var(--radius-lg)] p-6 sm:p-8"
      role="feed"
      aria-label="Incident timeline"
    >
      {entries.map((entry, index) => (
        <TimelineEntry key={entry.id} entry={entry} isLast={index === entries.length - 1} />
      ))}
    </div>
  );
}
