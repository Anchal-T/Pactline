"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ScrollTrigger } from "@/lib/gsap";

/**
 * Mounts its children a couple of frames after the parent commit so the landing page
 * doesn't mount every section in one synchronous block when the intro hands off.
 * The eager shell (nav + hero) paints first; below-fold chunks stream in behind it.
 */
export function DeferredMount({ children, delay = 0 }: { children: ReactNode; delay?: number }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!alive) return;
        if (delay > 0) timer = setTimeout(() => alive && setReady(true), delay);
        else setReady(true);
      });
    });
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
    };
  }, [delay]);

  useEffect(() => {
    if (!ready) return;
    const raf = requestAnimationFrame(() => ScrollTrigger.refresh());
    return () => cancelAnimationFrame(raf);
  }, [ready]);

  return ready ? <>{children}</> : null;
}
