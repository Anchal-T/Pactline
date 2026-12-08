import type { ReactNode } from "react";
import type { AppRoute } from "@/lib/nav";

/** Shared page heading and route description; each screen supplies its own content. */
export function Screen({ route, title, children }: { route: AppRoute; title?: string; children: ReactNode }) {
  return (
    <div className="grid gap-8">
      <div className="grid gap-2">
        <h1 className="font-display text-[2.4rem] leading-[1.05] font-normal tracking-[-0.02em] text-ink sm:text-[2.8rem]">{title ?? route.label}</h1>
        <p className="t-body max-w-[38rem]">{route.summary}</p>
      </div>
      {children}
    </div>
  );
}
