import { Nav } from "@/components/site/nav";
import { Footer } from "@/components/site/footer";
import { Hero } from "@/components/landing/hero";
import { Problem } from "@/components/landing/problem";
import { Swarm } from "@/components/landing/swarm";
import { Loop } from "@/components/landing/loop";
import { Specialists } from "@/components/landing/specialists";
import { WorldModel } from "@/components/landing/world-model";
import { Incident } from "@/components/landing/incident";
import { Safeguards } from "@/components/landing/safeguards";
import { Closing } from "@/components/landing/closing";
import { LandingIntro } from "@/components/landing/intro";
import { DeferredMount } from "@/components/landing/deferred-mount";

export default function HomePage() {
  return (
    <>
      <LandingIntro>
      <Nav />
      <main>
        <Hero />
        {/* Below-fold sections mount in staggered chunks after the hero paints, so the
            intro handoff never blocks the main thread mounting the whole page at once. */}
        <DeferredMount>
          <Specialists />
          <Swarm />
          <Problem />
        </DeferredMount>
        <DeferredMount delay={350}>
          <Loop />
          <WorldModel />
          <Incident />
          <Safeguards />
          <Closing />
        </DeferredMount>
      </main>
      <DeferredMount delay={350}>
        <Footer />
      </DeferredMount>
      </LandingIntro>
    </>
  );
}
