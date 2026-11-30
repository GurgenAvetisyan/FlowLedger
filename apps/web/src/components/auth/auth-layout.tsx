import { CircleDollarSign, Moon, ShieldCheck, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useTheme, type Theme } from "@/providers/theme-provider";

function ThemeControl() {
  const { theme, setTheme } = useTheme();
  const next: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={() => setTheme(next[theme])}
      aria-label={`Theme: ${theme}. Switch theme`}
    >
      {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
    </Button>
  );
}

export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-screen bg-background text-foreground lg:grid-cols-[1.05fr_0.95fr]">
      <section className="relative hidden overflow-hidden bg-slate-950 p-12 text-white lg:flex lg:flex-col">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_20%_20%,hsl(187_86%_35%/.45),transparent_38%),radial-gradient(circle_at_80%_80%,hsl(191_91%_30%/.3),transparent_42%)]" />
        <div className="relative flex items-center gap-3 text-lg font-semibold">
          <span className="grid size-10 place-items-center rounded-xl bg-teal-400 text-slate-950">
            <CircleDollarSign aria-hidden="true" />
          </span>
          FlowLedger
        </div>
        <div className="relative my-auto max-w-xl">
          <p className="text-sm font-semibold uppercase tracking-[0.22em] text-teal-300">
            Secure merchant workspace
          </p>
          <h1 className="mt-5 text-4xl font-semibold leading-tight xl:text-5xl">
            Explore modern merchant operations in a secure sandbox.
          </h1>
          <p className="mt-5 max-w-lg text-lg leading-8 text-slate-300">
            Sign in to a demonstration workspace with fictional performance data and sandbox-only
            tools.
          </p>
        </div>
        <div className="relative flex items-center gap-2 text-sm text-slate-300">
          <ShieldCheck className="size-4 text-teal-300" aria-hidden="true" />
          Session protected. Credentials stay on the server.
        </div>
      </section>
      <section className="flex min-h-screen flex-col">
        <header className="flex items-center justify-between p-5 sm:p-8">
          <div className="flex items-center gap-2 font-semibold lg:hidden">
            <CircleDollarSign className="text-primary" aria-hidden="true" />
            FlowLedger
          </div>
          <div className="ml-auto">
            <ThemeControl />
          </div>
        </header>
        <div className="flex flex-1 items-center justify-center px-5 pb-16 sm:px-8">
          <div className="w-full max-w-md">{children}</div>
        </div>
      </section>
    </main>
  );
}
