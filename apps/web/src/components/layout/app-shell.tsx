import { healthResponseSchema, type AuthResponse, type Membership } from "@flowledger/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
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
import { NavLink, Outlet, useLocation, useNavigate, useOutletContext } from "react-router-dom";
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
import { ApiError, authApi } from "@/lib/api-client";

const navigation = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/transactions", label: "Transactions", icon: CreditCard },
  { href: "/payment-links", label: "Payment links", icon: Link2 },
  { href: "/customers", label: "Customers", icon: Users },
  { href: "/crypto", label: "Crypto", icon: CircleDollarSign },
  { href: "/ai-insights", label: "AI insights", icon: Bot },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

const operatorNavigationItem = {
  href: "/operations",
  label: "Operations",
  icon: Activity,
} as const;

export interface WorkspaceContext {
  session: AuthResponse;
  membership: Membership | undefined;
}

export function useWorkspace(): WorkspaceContext {
  return useOutletContext<WorkspaceContext>();
}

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

function Navigation({
  isPlatformOperator,
  onNavigate,
}: {
  isPlatformOperator: boolean;
  onNavigate?: () => void;
}) {
  const items = isPlatformOperator ? [...navigation, operatorNavigationItem] : navigation;
  return (
    <nav aria-label="Primary navigation" className="space-y-1">
      {items.map(({ href, label, icon: Icon }) => (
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

function MerchantSummary({
  session,
  membership,
}: {
  session: AuthResponse;
  membership: Membership | undefined;
}) {
  const name = `${session.user.firstName} ${session.user.lastName}`;
  const initials = `${session.user.firstName[0] ?? ""}${session.user.lastName[0] ?? ""}`;
  return (
    <div className="flex items-center gap-3">
      <Avatar fallback={initials} label={name} />
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {membership?.merchant.name ?? session.user.email}
        </p>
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

function SidebarContent({
  session,
  membership,
  onNavigate,
}: {
  session: AuthResponse;
  membership: Membership | undefined;
  onNavigate?: () => void;
}) {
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
        <Navigation
          isPlatformOperator={Boolean(session.platformOperator)}
          onNavigate={onNavigate}
        />
      </div>
      <Separator className="my-4" />
      <MerchantSummary session={session} membership={membership} />
      <div className="mt-3">
        <HealthIndicator />
      </div>
    </div>
  );
}

export function AppShell() {
  const session = useOutletContext<AuthResponse>();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [selectedMerchantId, setSelectedMerchantId] = useState(
    session.memberships[0]?.merchant.id ?? "",
  );
  const membership =
    session.memberships.find(({ merchant }) => merchant.id === selectedMerchantId) ??
    session.memberships[0];
  const fullName = `${session.user.firstName} ${session.user.lastName}`;
  const initials = `${session.user.firstName[0] ?? ""}${session.user.lastName[0] ?? ""}`;
  const finishLogout = () => {
    queryClient.removeQueries({
      predicate: ({ queryKey }) =>
        queryKey.some(
          (key) =>
            typeof key === "string" &&
            ["auth", "user", "merchant", "insights", "merchant-insights", "operations"].includes(
              key,
            ),
        ),
    });
    navigate("/login", { replace: true });
  };
  const logout = useMutation({
    mutationFn: authApi.logout,
    onSuccess: finishLogout,
    onError: (error) => {
      if (error instanceof ApiError && error.status === 401) finishLogout();
    },
  });
  const allNavItems = session.platformOperator
    ? [...navigation, operatorNavigationItem]
    : navigation;
  const current = allNavItems.find(({ href }) =>
    href === "/" ? location.pathname === "/" : location.pathname.startsWith(href),
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      <aside className="fixed inset-y-0 left-0 hidden w-64 border-r bg-card p-5 lg:block">
        <SidebarContent session={session} membership={membership} />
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
                <SidebarContent
                  session={session}
                  membership={membership}
                  onNavigate={() => setMobileNavigationOpen(false)}
                />
              </SheetContent>
            </Sheet>
          </div>
          <nav aria-label="Breadcrumb" className="min-w-0 flex-1 text-sm">
            <ol className="flex items-center gap-2">
              <li className="text-muted-foreground">
                {membership?.merchant.name ?? "No merchant"}
              </li>
              <li aria-hidden="true">/</li>
              <li className="truncate font-medium">{current?.label ?? "Page not found"}</li>
            </ol>
          </nav>
          <Badge variant="outline" className="hidden sm:inline-flex">
            Sandbox
          </Badge>
          {session.memberships.length > 1 ? (
            <label>
              <span className="sr-only">Active merchant</span>
              <select
                aria-label="Active merchant"
                className="min-h-11 max-w-28 rounded-lg border border-input bg-background px-2 text-sm sm:max-w-48 sm:px-3"
                value={membership?.merchant.id ?? ""}
                onChange={(event) => setSelectedMerchantId(event.target.value)}
              >
                {session.memberships.map(({ merchant }) => (
                  <option key={merchant.id} value={merchant.id}>
                    {merchant.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <ThemeSelector />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                className="gap-2 px-2"
                aria-label={`${fullName} account details`}
              >
                <Avatar fallback={initials} label={fullName} />
                <span className="hidden text-left md:block">
                  <span className="block text-xs font-medium">{fullName}</span>
                  <span className="block text-[11px] text-muted-foreground">
                    {session.user.email}
                  </span>
                </span>
                <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="p-3">
              <DropdownMenuLabel className="text-sm">{session.user.email}</DropdownMenuLabel>
              <DropdownMenuItem
                disabled={logout.isPending}
                onSelect={(event) => {
                  event.preventDefault();
                  logout.mutate();
                }}
              >
                {logout.isPending ? "Signing out…" : "Sign out"}
              </DropdownMenuItem>
              {logout.isError ? (
                <p role="alert" className="mt-2 max-w-56 text-xs text-destructive">
                  Sign out could not be completed. Your session remains active; please retry.
                </p>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </header>
        <main className="mx-auto w-full max-w-[90rem] overflow-x-hidden p-4 sm:p-6 lg:p-8">
          <Outlet context={{ session, membership } satisfies WorkspaceContext} />
        </main>
      </div>
    </div>
  );
}
