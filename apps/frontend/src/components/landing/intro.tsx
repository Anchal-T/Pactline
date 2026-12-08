"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { gsap, prefersReducedMotion, useGSAP } from "@/lib/gsap";
import { lockScroll } from "@/lib/lenis";

type Phase = "loading" | "ready" | "exiting" | "done";

const WORDMARK = "Amber's Pactline";
const CHARS = Array.from(WORDMARK);

const DOT_COLORS = [
  "bg-pine",
  "bg-pine/60",
  "bg-paper",
  "bg-ink",
  "bg-ink/30",
  "bg-ink/60",
  "bg-[var(--gold-line)]",
  "bg-[var(--gold-line)]/70",
];

const DOT_COUNT = 88;

export function LandingIntro({ children }: { children?: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const markRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLButtonElement>(null);
  const dotsRef = useRef<HTMLDivElement>(null);
  const exitRef = useRef<ReturnType<typeof gsap.timeline> | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");

  const startExit = useCallback(() => {
    if (phase !== "ready") return;
    setPhase("exiting");
    if (exitRef.current) exitRef.current.play();
    else {
      document.documentElement.classList.remove("landing-intro-lock");
      lockScroll(false);
      setPhase("done");
    }
  }, [phase]);

  useGSAP(() => {
    const root = rootRef.current;
    if (!root) return;

    if (prefersReducedMotion()) {
      setPhase("done");
      return;
    }

    lockScroll(true);
    document.documentElement.classList.add("landing-intro-lock");

    const mark = markRef.current;
    const hint = hintRef.current;
    const dots = dotsRef.current;
    if (!mark || !hint || !dots) return;

    const letters = gsap.utils.toArray<HTMLElement>(".intro-char-inner", mark);
    gsap.set(mark, { transformOrigin: "50% 50%" });
    gsap.set(letters, { yPercent: 112 });
    gsap.set(hint, { autoAlpha: 0 });

    const dotEls: HTMLElement[] = [];
    const dotTweens: gsap.core.Tween[] = [];
    for (let i = 0; i < DOT_COUNT; i++) {
      const dot = document.createElement("div");
      const size = 2 + Math.random() * 5;
      const color = DOT_COLORS[Math.floor(Math.random() * DOT_COLORS.length)];
      dot.className = `absolute rounded-full ${color}`;
      dot.style.width = `${size}px`;
      dot.style.height = `${size}px`;
      dot.style.left = `${Math.random() * 100}%`;
      dot.style.top = `${Math.random() * 100}%`;
      dot.style.opacity = String(0.3 + Math.random() * 0.7);
      dots.appendChild(dot);
      dotEls.push(dot);

      dotTweens.push(
        gsap.to(dot, {
          x: () => (Math.random() - 0.5) * 60,
          y: () => (Math.random() - 0.5) * 60,
          duration: 3 + Math.random() * 4,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
          delay: Math.random() * 2,
        }),
        gsap.to(dot, {
          opacity: () => 0.2 + Math.random() * 0.6,
          duration: 1.5 + Math.random() * 2,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
          delay: Math.random() * 1.5,
        }),
      );
    }

    const load = gsap.timeline({ delay: 0.2 });
    load
      .to(letters, { yPercent: 0, duration: 0.85, ease: "expo.out", stagger: 0.045 }, 0)
      .to(hint, { autoAlpha: 1, duration: 0.5, ease: "alpha" }, 1.35)
      .call(() => setPhase("ready"), [], 1.9);

    // The root overlay stays opaque through the exit: the wordmark zooms and fades into the paper
    // background. The last painted frame is that solid paper, so when the page mounts at "done" the
    // handoff reads as the loader lifting rather than a blank gap.
    const exit = gsap.timeline({ paused: true });
    exit
      .call(() => dotTweens.forEach((t) => t.kill()), [], 0)
      .to(hint, { autoAlpha: 0, duration: 0.25, ease: "alpha" }, 0)
      .to(dotEls, { autoAlpha: 0, duration: 0.4, ease: "alpha", stagger: 0.02 }, 0)
      .to(mark, { scale: 10, duration: 1.1, ease: "expo.in" }, 0)
      .to(mark, { autoAlpha: 0, duration: 0.28, ease: "alpha" }, 0.82)
      .call(
        () => {
          document.documentElement.classList.remove("landing-intro-lock");
          lockScroll(false);
          setPhase("done");
        },
        [],
        1.25,
      );
    exitRef.current = exit;

    return () => {
      exitRef.current = null;
      document.documentElement.classList.remove("landing-intro-lock");
      lockScroll(false);
      dotEls.forEach((el) => gsap.killTweensOf(el));
      dots.innerHTML = "";
    };
  });

  useEffect(() => {
    if (phase !== "ready") return;
    if (window.scrollY > 4) {
      startExit();
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === " ") startExit();
    };
    window.addEventListener("wheel", startExit, { once: true, passive: true });
    window.addEventListener("touchmove", startExit, { once: true, passive: true });
    window.addEventListener("scroll", startExit, { once: true, passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("wheel", startExit);
      window.removeEventListener("touchmove", startExit);
      window.removeEventListener("scroll", startExit);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [phase, startExit]);

  useEffect(
    () => () => {
      document.documentElement.classList.remove("landing-intro-lock");
      lockScroll(false);
    },
    [],
  );

  if (phase === "done") return <>{children}</>;

  return (
    <div ref={rootRef} data-landing-intro data-state={phase} className="fixed inset-0 z-[80] overflow-hidden bg-paper text-ink">
      <div ref={dotsRef} className="absolute inset-0 pointer-events-none" aria-hidden />
      <div className="absolute inset-0 flex items-center justify-center px-5">
        <div ref={markRef} className="intro-wordmark inline-block font-display text-[clamp(2.75rem,10vw,9rem)] leading-[0.95] font-medium tracking-[-0.035em]" role="img" aria-label="Amber's Pactline">
          {CHARS.map((char, index) =>
            char === " " ? (
              <span key={index} className="inline-block w-[0.3em]" aria-hidden />
            ) : (
              <span key={index} className="intro-char inline-block h-[1.05em] overflow-hidden" aria-hidden>
                <span className="intro-char-inner inline-block will-change-transform">{char}</span>
              </span>
            ),
          )}
        </div>
      </div>

      <button
        ref={hintRef}
        type="button"
        onClick={startExit}
        disabled={phase !== "ready"}
        className="absolute inset-x-0 bottom-7 mx-auto w-fit cursor-pointer border-0 bg-transparent p-0 font-mono text-[0.75rem] tracking-[0.14em] text-ink-3 uppercase transition-colors duration-200 hover:text-ink disabled:cursor-default sm:bottom-9"
      >
        [ Scroll to continue ]
      </button>
    </div>
  );
}
