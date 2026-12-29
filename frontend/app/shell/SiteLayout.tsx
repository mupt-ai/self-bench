import React from "react";
import { Outlet, useLocation, useNavigate, useOutletContext } from "react-router";
import { cn } from "../../shared/ui/cn";
import { AppLockup } from "../../shared/ui/Lockup";
import { pageGutter } from "../../shared/ui/layout";
import { Button } from "../../shared/ui/ui";
import { SidebarInset, SidebarTrigger } from "../primitives/sidebar";
import { defaultOrg, rememberOrg, type SiteOrg, type SiteUser, useSession } from "../session";
import { SetupDialog } from "../setup/SetupDialog";
import { SetupUnavailable } from "../setup/SetupRows";
import { SetupStatusContext, useSetupStatusSource } from "../setup/SetupStatus";
import { MobileSidebar, SiteSidebar } from "./SiteSidebar";
import { UserMenu } from "./UserMenu";
import { type Activity, useActivity } from "./useActivity";

export interface OrgContext {
  activity?: Activity;
  org: SiteOrg;
  orgs: SiteOrg[];
}

/** The org the page is showing, chosen in the sidebar and remembered in this browser. */
export function useOrg(): OrgContext {
  return useOutletContext<OrgContext>();
}

/** Navigation plus the current org; every signed-in page renders inside it. */
export function SiteLayout({
  user,
  orgs,
  managedOffering,
}: {
  user: SiteUser;
  orgs: SiteOrg[];
  managedOffering: boolean;
}) {
  const { signOut } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [org, setOrg] = React.useState(() => defaultOrg(orgs));
  const activity = useActivity(org.login);
  const setup = useSetupStatusSource(org.login, managedOffering);
  const runningCount = activity && activity !== "error" ? activity.jobs.length : undefined;
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(() => {
    try {
      return window.localStorage.getItem("selfbench.sidebar.collapsed") === "true";
    } catch {
      return false;
    }
  });
  const toggleSidebar = () => {
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      try {
        window.localStorage.setItem("selfbench.sidebar.collapsed", String(next));
      } catch {
        // Sidebar state is a convenience; keep the UI usable when storage is unavailable.
      }
      return next;
    });
  };
  React.useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const changed = () => {
      if (media.matches) setMenuOpen(false);
    };
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  const choose = (next: SiteOrg) => {
    rememberOrg(next.login);
    setOrg(next);
    setMenuOpen(false);
    if (
      location.pathname !== "/running" &&
      location.pathname !== "/" &&
      !location.pathname.startsWith("/settings/")
    )
      void navigate("/");
  };
  return (
    <SetupStatusContext.Provider value={setup}>
      <div
        className={cn(
          "flex h-svh overflow-hidden transition-[padding] duration-200 ease-linear",
          sidebarCollapsed ? "md:pl-12" : "md:pl-64",
        )}
      >
        <div
          className={cn(
            "group/sidebar fixed inset-y-0 left-0 z-20 hidden border-r border-border bg-background text-sidebar-foreground transition-[width] duration-200 ease-linear md:block",
            sidebarCollapsed ? "w-12" : "w-64",
          )}
          data-state={sidebarCollapsed ? "collapsed" : "expanded"}
          data-collapsible={sidebarCollapsed ? "icon" : ""}
          data-variant="sidebar"
          data-side="left"
        >
          <SiteSidebar
            runningCount={runningCount}
            user={user}
            org={org}
            orgs={orgs}
            onSelect={choose}
            onSignOut={signOut}
            billing={managedOffering}
            onSetup={setup.incomplete ? setup.openDialog : undefined}
            collapsed={sidebarCollapsed}
          />
        </div>
        <SidebarInset>
          <header
            className={cn("z-10 h-14 shrink-0 border-b border-border bg-background", pageGutter)}
          >
            <div className="flex h-full w-full min-w-0 items-center justify-between">
              <SidebarTrigger
                type="button"
                aria-label={sidebarCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
                title={sidebarCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
                onClick={toggleSidebar}
                className="-ml-2 hidden md:inline-flex"
              />
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Open Navigation"
                  aria-haspopup="dialog"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen(true)}
                  className="md:hidden"
                >
                  <svg
                    width="20"
                    height="20"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    aria-hidden="true"
                  >
                    <path d="M3 5h14M3 10h14M3 15h14" />
                  </svg>
                </Button>
                <div className="md:hidden">
                  <AppLockup />
                </div>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <UserMenu user={user} onSignOut={signOut} />
              </div>
            </div>
          </header>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
            <Outlet context={{ org, orgs, activity } satisfies OrgContext} key={org.login} />
          </div>
        </SidebarInset>
        {menuOpen && (
          <MobileSidebar
            runningCount={runningCount}
            user={user}
            org={org}
            orgs={orgs}
            onSelect={choose}
            onSignOut={signOut}
            billing={managedOffering}
            onSetup={setup.incomplete ? setup.openDialog : undefined}
            onClose={() => setMenuOpen(false)}
          />
        )}
        {setup.dialogOpen &&
          (setup.credentials ? (
            <SetupDialog
              key={org.login}
              org={org.login}
              credentials={setup.credentials}
              canManage={setup.canManage}
              subscriptions={setup.subscriptions}
              dockerSandbox={setup.dockerSandbox}
              refresh={setup.refresh}
              onClose={setup.closeDialog}
            />
          ) : (
            <SetupUnavailable
              error={setup.error}
              onRetry={() => void setup.refresh()}
              onClose={setup.closeDialog}
            />
          ))}
      </div>
    </SetupStatusContext.Provider>
  );
}
