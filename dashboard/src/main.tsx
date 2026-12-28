import { render } from "preact";
import { Suspense, lazy, useEffect, type ReactNode } from "react";
import { CSPProvider } from "@cloudflare/kumo/primitives/csp-provider";
import { Toasty } from "@cloudflare/kumo/components/toast";
import { TooltipProvider } from "@cloudflare/kumo/components/tooltip";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Button } from "@cloudflare/kumo/components/button";
import { LinkProvider } from "@cloudflare/kumo/utils";
import { AppLink, Redirect, match, navigate, useLocation } from "./lib/router";
import { defaultConnectAccess, isAccess } from "./lib/access";
import { actions, toasts, useStore } from "./lib/store";
import { AppCommandPalette } from "./components/command-palette";
import { GlobalDialogs } from "./components/dialogs";
import { AppLoading, DialogFocusReturn } from "./components/app-states";
import { PageCenter } from "./components/common";
import { AppShell } from "./components/shell";
import { DevicesPage } from "./pages/devices";
import { DeviceFilesPage, DeviceOverviewPage, DeviceSettingsPage } from "./pages/device";
import { ConnectPage } from "./pages/connect";
import { InvitationPage } from "./pages/invitation";
import { SignInPage } from "./pages/sign-in";
import { connectBackend } from "./lib/backend";
import { remoteBackend } from "./lib/remote-backend";
import { UpdateWatcher } from "./components/update";
import { startListMotion } from "@remote/ui/list-motion";
import { moveToHttps } from "./lib/https-here";

// Page code loads on demand, then the rest prefetches when the browser is idle so later visits never flash blank.
const load = {
  UsersPage: () => import("./pages/users"),
  HistoryPage: () => import("./pages/history"),
  SettingsPage: () => import("./pages/settings"),
  DiagnosticsPage: () => import("./pages/diagnostics"),
  SessionPage: () => import("./pages/session"),
  TerminalPage: () => import("./pages/terminal"),
};
const UsersPage = lazy(() => load.UsersPage().then((m) => ({ default: m.UsersPage })));
const HistoryPage = lazy(() => load.HistoryPage().then((m) => ({ default: m.HistoryPage })));
const SettingsPage = lazy(() => load.SettingsPage().then((m) => ({ default: m.SettingsPage })));
const DiagnosticsPage = lazy(() => load.DiagnosticsPage().then((m) => ({ default: m.DiagnosticsPage })));
const SessionPage = lazy(() => load.SessionPage().then((m) => ({ default: m.SessionPage })));
const TerminalPage = lazy(() => load.TerminalPage().then((m) => ({ default: m.TerminalPage })));
const prefetch = () => Object.values(load).forEach((l) => void l());
if ("requestIdleCallback" in window) requestIdleCallback(prefetch, { timeout: 3000 });
else setTimeout(prefetch, 1500);

function NotFound() {
  return (
    <AppShell crumbs={[{ label: "Not found" }]}>
      <Empty title="This page doesn't exist" contents={<Button onClick={() => navigate("/devices")}>Go to devices</Button>} />
    </AppShell>
  );
}

/** Where to go after signing in: the page that sent you to sign in, if it's an app page. */
function nextPath(query: URLSearchParams) {
  const next = query.get("next");
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/sign-in") ? next : "/devices";
}

function WaitingForApproval() {
  return (
    <PageCenter>
      <LayerCard className="grid w-full max-w-sm gap-4 px-6 py-5">
        <div className="grid gap-1.5">
          <h1 className="text-lg font-semibold">Waiting for approval</h1>
          <p className="text-base text-kumo-subtle">An owner or admin needs to approve your account before you can open Remote.</p>
        </div>
        <Button onClick={() => void actions.signOut()}>Sign out</Button>
      </LayerCard>
    </PageCenter>
  );
}

function Routes() {
  const { path, query } = useLocation();
  const authReady = useStore((s) => s.authReady);
  const me = useStore((s) => s.me);
  let m: Record<string, string> | null;
  // Nobody signed in: the sign-in page is the only page.
  if (!authReady) return <AppLoading />;
  if (me?.pendingApproval) return <WaitingForApproval />;
  // Everyone signs in at the same page now; the old page for invited users leads there.
  if (path === "/member") return <Redirect to={me ? "/devices" : "/sign-in"} />;
  if (path === "/invitation") return <InvitationPage />;
  if (!me) {
    if (path === "/sign-in") return <SignInPage />;
    const here = window.location.pathname + window.location.search;
    return <Redirect to={path === "/" || path === "/devices" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(here)}`} />;
  }
  if (path === "/sign-in") return <Redirect to={nextPath(query)} />;
  if (path === "/") return <Redirect to="/devices" />;
  if (path === "/devices") return <DevicesPage />;
  if ((m = match("/devices/:id", path))) return <DeviceOverviewPage key={m.id} id={m.id} />;
  if ((m = match("/devices/:id/settings", path))) return <DeviceSettingsPage key={m.id} id={m.id} />;
  if ((m = match("/devices/:id/files", path))) return <DeviceFilesPage key={m.id} id={m.id} />;
  if ((m = match("/devices/:id/terminal", path))) return <TerminalPage key={m.id} id={m.id} />;
  // Who is connected now is shown on each device: old links arrive there.
  if (path === "/sessions") return <Redirect to="/devices" />;
  if (path === "/users") return <UsersPage />;
  // It was called People for a while: old links and bookmarks still arrive.
  if (path === "/people") return <Redirect to="/users" />;
  if (path === "/history") return <HistoryPage tab="sessions" />;
  if (path === "/history/events") return <HistoryPage tab="activity" />;
  if (path === "/history/security") return <HistoryPage tab="security" />;
  if (path === "/settings") return <SettingsPage tab="preferences" />;
  if (path === "/settings/account") return <SettingsPage tab="account" />;
  if (path === "/settings/server") return <SettingsPage tab="server" />;
  if (path === "/settings/diagnostics") return <DiagnosticsPage />;
  if (path === "/account" || path === "/account/authentication") return <Redirect to="/settings/account" />;
  const access = query.get("access");
  const requestedAccess = isAccess(access) ? access : defaultConnectAccess;
  if ((m = match("/connect/:id", path))) return <ConnectPage key={`${m.id}:${requestedAccess}`} id={m.id} requestedAccess={requestedAccess} />;
  if ((m = match("/session/:id", path))) return <SessionPage key={`${m.id}:${requestedAccess}`} id={m.id} requestedAccess={requestedAccess} />;
  return <NotFound />;
}

function SignedInOnly({ children }: { children: ReactNode }) {
  return useStore((s) => !!s.me && !s.me.pendingApproval) ? <>{children}</> : null;
}

function App() {
  const choice = useStore(s => s.me && !s.me.pendingApproval ? s.personal.theme : "system");
  useEffect(() => {
    const dark = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const theme = choice === "system" ? (dark.matches ? "dark" : "light") : choice;
      document.documentElement.dataset.mode = theme;
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.setAttribute("content", theme);
    };
    apply();
    dark.addEventListener("change", apply);
    return () => dark.removeEventListener("change", apply);
  }, [choice]);
  return (
    <CSPProvider disableStyleElements>
      <LinkProvider component={AppLink}>
        <TooltipProvider>
          <Toasty toastManager={toasts}>
            <Suspense fallback={<AppLoading />}>
              <Routes />
            </Suspense>
            <SignedInOnly>
              <AppCommandPalette />
              <GlobalDialogs />
              <DialogFocusReturn />
              <UpdateWatcher />
            </SignedInOnly>
          </Toasty>
        </TooltipProvider>
      </LinkProvider>
    </CSPProvider>
  );
}

void moveToHttps(window.location).then((moved) => {
  if (moved) return;
  connectBackend(remoteBackend);
  startListMotion();
  render(<App />, document.getElementById("root")!);
  actions.restoreSession();
});
