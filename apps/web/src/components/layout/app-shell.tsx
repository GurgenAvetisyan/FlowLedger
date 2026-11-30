import { healthResponseSchema } from "@flowledger/shared";
import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  ChevronDown,
  CircleDollarSign,
  CreditCard,
  LayoutDashboard,
  Link2,
  Menu,
  Moon,
  Settings,
  Sun,
  Users,
} from "lucide-react";
import { useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Avatar, Badge, Separator } from "@/components/ui/display";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/overlays";
import { Button } from "@/components/ui/button";
import { useTheme, type Theme } from "@/providers/theme-provider";
import { cn } from "@/lib/utils";

const navigation = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/transactions", label: "Transactions", icon: CreditCard },
  { href: "/payment-links", label: "Payment links", icon: Link2 },
  { href: "/customers", label: "Customers", icon: Users },
  { href: "/crypto", label: "Crypto", icon: CircleDollarSign },
  { href: "/ai-insights", label: "AI insights", icon: Bot },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

async function fetchHealth() {
  const response = await fetch("/api/v1/health");
  if (!response.ok) throw new Error("Backend unavailable");
  return healthResponseSchema.parse(await response.json());
}

export function HealthIndicator() {
  const health = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    retry: 1,
    retryDelay: 0,
  });
  const status = health.isPending ? "Connecting" : health.isSuccess ? "Connected" : "Unavailable";
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
      <span
        className={cn(
          "size-2 rounded-full",
          health.isPending && "animate-pulse bg-warning motion-reduce:animate-none",
          health.isSuccess && "bg-success",
          health.isError && "bg-destructive",
        )}
        aria-hidden="true"
      />
      API {status}
    </div>
  );
}

function Brand() {
  return (
    <NavLink to="/" className="flex min-h-11 items-center gap-3 font-semibold tracking-tight">
      <span className="grid size-9 place-items-center rounded-lg bg-primary text-primary-foreground">
        <CircleDollarSign className="size-5" aria-hidden="true" />
      </span>
      FlowLedger
    </NavLink>
  );
}

function Navigation({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav aria-label="Primary navigation" className="space-y-1">
      {navigation.map(({ href, label, icon: Icon }) => (
        <NavLink
          key={href}
          to={href}
          end={href === "/"}
          onClick={onNavigate}
          className={({ isActive }) =>
            cn(
              "flex min-h-11 items-center gap-3 rounded-lg px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
              isActive && "bg-accent text-accent-foreground",
            )
          }
        >
          <Icon className="size-4.5" aria-hidden="true" />
          {label}
        </NavLink>
      ))}
    </nav>
  );
}

function MerchantSummary() {
  return (
    <div className="flex items-center gap-3">
      <Avatar fallback="AD" label="Alex Doe" />
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">Alex Doe</p>
        <p className="truncate text-xs text-muted-foreground">Demo Merchant</p>
      </div>
    </div>
  );
}

function ThemeSelector() {
  const { theme, setTheme } = useTheme();
  const labels: Record<Theme, string> = { light: "Light", dark: "Dark", system: "System" };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={`Theme: ${labels[theme]}`}>
          {theme === "dark" ? (
            <Moon className="size-5" aria-hidden="true" />
          ) : (
            <Sun className="size-5" aria-hidden="true" />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuLabel className="px-3 py-2 text-xs text-muted-foreground">
          Appearance
        </DropdownMenuLabel>
        {(["light", "dark", "system"] as const).map((option) => (
          <DropdownMenuItem key={option} onSelect={() => setTheme(option)}>
            {labels[option]}
            {theme === option ? <span className="ml-auto">✓</span> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col">
      <Brand />
      <div className="mt-7">
        <Badge
          variant="outline"
          className="border-warning/30 bg-warning/10 text-warning-foreground"
        >
          Sandbox
        </Badge>
      </div>
      <div className="mt-5 flex-1">
        <Navigation onNavigate={onNavigate} />
      </div>
      <Separator className="my-4" />
      <MerchantSummary />
      <div className="mt-3">
        <HealthIndicator />
      </div>
    </div>
  );
}

export function AppShell() {
  const location = useLocation();
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const current = navigation.find(({ href }) =>
    href === "/" ? location.pathname === "/" : location.pathname.startsWith(href),
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      <aside className="fixed inset-y-0 left-0 hidden w-64 border-r bg-card p-5 lg:block">
        <SidebarContent />
      </aside>
      <div className="lg:pl-64">
        <header className="sticky top-0 z-30 flex min-h-16 items-center gap-3 border-b bg-background/95 px-4 backdrop-blur sm:px-6 lg:px-8">
          <div className="lg:hidden">
            <Sheet open={mobileNavigationOpen} onOpenChange={setMobileNavigationOpen}>
              <SheetTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Open navigation">
                  <Menu className="size-5" aria-hidden="true" />
                </Button>
              </SheetTrigger>
              <SheetContent>
                <SheetTitle className="sr-only">Navigation</SheetTitle>
                <SheetDescription className="sr-only">
                  Browse the FlowLedger demonstration workspace.
                </SheetDescription>
                <SidebarContent onNavigate={() => setMobileNavigationOpen(false)} />
              </SheetContent>
            </Sheet>
          </div>
          <nav aria-label="Breadcrumb" className="min-w-0 flex-1 text-sm">
            <ol className="flex items-center gap-2">
              <li className="text-muted-foreground">Demo Merchant</li>
              <li aria-hidden="true">/</li>
              <li className="truncate font-medium">{current?.label ?? "Page not found"}</li>
            </ol>
          </nav>
          <Badge variant="outline" className="hidden sm:inline-flex">
            Sandbox
          </Badge>
          <ThemeSelector />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                className="gap-2 px-2"
                aria-label="AD Alex Doe demo account details"
              >
                <Avatar fallback="AD" label="Alex Doe" />
                <span className="hidden text-left md:block">
                  <span className="block text-xs font-medium">Alex Doe</span>
                  <span className="block text-[11px] text-muted-foreground">Demo account</span>
                </span>
                <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="p-3">
              <DropdownMenuLabel className="text-sm">Demo account</DropdownMenuLabel>
              <p className="mt-1 text-xs text-muted-foreground">
                Account actions are unavailable in this foundation.
              </p>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>
        <main className="mx-auto w-full max-w-[90rem] overflow-x-hidden p-4 sm:p-6 lg:p-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
