import { Logo } from "@/components/site/logo";
import { ThemeToggle } from "@/components/site/theme-toggle";
import { AuthCrumbs, AuthSwitch } from "@/components/auth/auth-nav";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-[100dvh] gap-3 p-3 sm:p-4 lg:grid-cols-12">
      <aside className="relative hidden overflow-hidden rounded-[var(--radius-xl)] bg-surface ring-1 ring-line ring-inset lg:col-span-6 lg:block xl:col-span-7">
        <video
          src="/auth_vid.webm"
          autoPlay
          muted
          loop
          playsInline
          preload="auto"
          aria-hidden
          className="absolute inset-0 size-full object-cover"
        />
      </aside>

      <main className="flex flex-col px-3 py-4 sm:px-8 lg:col-span-6 lg:px-12 xl:col-span-5 xl:px-16">
        <header className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-6">
            <Logo className="lg:hidden" />
            <AuthCrumbs />
          </div>
          <ThemeToggle />
        </header>

        <div className="mx-auto flex w-full max-w-[25rem] flex-1 flex-col justify-center py-14">
          <AuthSwitch />
          {children}
        </div>
      </main>
    </div>
  );
}
