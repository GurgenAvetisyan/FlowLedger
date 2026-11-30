import { healthResponseSchema } from "@flowledger/shared";
import { useQuery } from "@tanstack/react-query";
import { Activity, ArrowRight, Layers3 } from "lucide-react";
import { motion } from "framer-motion";
import { Button } from "./components/ui/button";

async function fetchHealth() {
  const response = await fetch("/api/v1/health");
  if (!response.ok) throw new Error("Backend unavailable");
  return healthResponseSchema.parse(await response.json());
}

export function App() {
  const health = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    retry: 1,
    retryDelay: 0,
  });

  const status = health.isPending ? "Connecting…" : health.isSuccess ? "Connected" : "Unavailable";

  return (
    <main className="relative min-h-screen overflow-hidden">
      <div className="absolute inset-0 bg-grid opacity-30" aria-hidden="true" />
      <div className="relative mx-auto flex min-h-screen max-w-6xl flex-col px-6 py-6 sm:px-10">
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-3 font-semibold tracking-tight">
            <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground">
              <Layers3 className="size-5" aria-hidden="true" />
            </span>
            FlowLedger
          </div>
          <div
            className="flex items-center gap-2 rounded-full border border-border bg-white/5 px-3 py-1.5 text-xs text-slate-300"
            role="status"
          >
            <span
              className={`size-2 rounded-full ${health.isSuccess ? "bg-emerald-400" : health.isPending ? "animate-pulse bg-amber-400" : "bg-rose-400"}`}
            />
            API {status}
          </div>
        </header>

        <section className="flex flex-1 items-center py-20">
          <motion.div
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.55 }}
            className="max-w-3xl"
          >
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-sm text-cyan-200">
              <Activity className="size-4" aria-hidden="true" />
              Phase 1 foundation
            </div>
            <h1 className="text-balance text-5xl font-semibold leading-[1.05] tracking-tight sm:text-7xl">
              Financial operations, brought into focus.
            </h1>
            <p className="mt-7 max-w-2xl text-lg leading-8 text-slate-300 sm:text-xl">
              FlowLedger is the secure, dependable foundation for a unified merchant financial
              workspace. The platform is ready for its next carefully scoped phase.
            </p>
            <div className="mt-9 flex flex-wrap gap-3">
              <Button size="lg">
                Foundation ready
                <ArrowRight className="ml-2 size-4" aria-hidden="true" />
              </Button>
              <Button size="lg" variant="outline" asChild>
                <a href="/api/v1/health">View API health</a>
              </Button>
            </div>
          </motion.div>
        </section>

        <footer className="border-t border-border py-5 text-sm text-slate-500">
          FlowLedger · Reliable by design
        </footer>
      </div>
    </main>
  );
}
