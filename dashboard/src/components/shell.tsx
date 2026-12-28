import { NotificationBell } from "./notifications";
import { Keys } from "@remote/ui/keys";
import { BuildChannelBadge } from "./build-channel-badge";
import { forwardRef, useEffect, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Breadcrumbs } from "@cloudflare/kumo/components/breadcrumbs";
import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import {
  CaretUpIcon,
  ClockCounterClockwiseIcon,
  DesktopIcon,
  GearSixIcon,
  MagnifyingGlassIcon,
  MonitorIcon,
  SignOutIcon,
  UserGearIcon,
  UsersIcon,
} from "@phosphor-icons/react";
import { LinkProvider } from "@cloudflare/kumo/utils";
import { AppLink, navigate, useLocation } from "../lib/router";
import { actions, setState, useStore } from "../lib/store";
import { isAdmin } from "../lib/access";
import { deviceIcon } from "../lib/icons";
import { Avatar, cx } from "./common";
import { AccessCountdown } from "./access-countdown";
import { RoleBadge } from "./role-badge";
import { UpdateButton } from "./update";
import { BRAND } from "../lib/brand";
import { Banner } from "@cloudflare/kumo/components/banner";
import { useStaleSince } from "../lib/reachability";
import { formatTime } from "../lib/clock";

export type Crumb = { label: string; href?: string };

// Kumo Breadcrumbs.Link sends its destination as `to`.
const BreadcrumbAnchor = forwardRef<HTMLAnchorElement, ComponentPropsWithoutRef<typeof AppLink>>(
  ({ to, href, ...props }, ref) => <AppLink ref={ref} {...props} href={href ?? to} />,
);

const SIDEBAR_KEY = "remote.sidebar";
/** This browser's choice for the sidebar: icons only, or open. Each browser keeps its own. */
const storedCollapsed = () => {
  try { return localStorage.getItem(SIDEBAR_KEY) === "collapsed"; } catch { return false; }
};
const keepCollapsed = (collapsed: boolean) => {
  try { localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "open"); } catch { /* Not kept: it opens the next time. */ }
};

/** True while the sidebar is shrunk to icons. Never on a phone, where it is a sheet that opens over the page. */
function useCollapsed() {
  const { state, isMobile } = useSidebar();
  return !isMobile && state === "collapsed";
}

/**
 * The sidebar animates by its width alone. Nothing inside it changes layout when it flips between open and icons only:
 * every control keeps one structure, the sidebar's own width clips what no longer fits, and labels fade. Anything that
 * must keep a fixed width (a label, so it is never squeezed or re-wrapped) is measured from the open width, which is
 * --sidebar-width. The group-data-[icons]/sidebar classes (written out in full so Tailwind finds them) read the
 * "data-icons" mark that AppSidebar puts on the sidebar, so a phone's sheet, which has no icons-only state, never
 * plays them. EASE is the sidebar's own timing, so a control's size or place eases exactly with the sidebar's width.
 * Both are skipped for reduced motion.
 */
const EASE = "duration-(--sidebar-animation-duration) ease-(--sidebar-easing) motion-reduce:transition-none";
/** Text that fades out quickly as the sidebar closes and in once it has opened enough to show it. */
const FADE = "transition-opacity delay-100 duration-150 ease-out group-data-[icons]/sidebar:opacity-0 group-data-[icons]/sidebar:delay-0 motion-reduce:transition-none";

const nav = [
  { href: "/devices", label: "Devices", icon: DesktopIcon, match: ["/devices", "/connect", "/session"] },
  { href: "/users", label: "Users", icon: UsersIcon, match: ["/users"] },
  { href: "/history", label: "History", icon: ClockCounterClockwiseIcon, match: ["/history"] },
];

export function BrandMark() {
  return (
    <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-kumo-brand text-white" aria-hidden>
      <MonitorIcon size={14} />
    </span>
  );
}

/** The product's name above a page that has no sidebar, such as sign in. */
export function BrandHeader() {
  return (
    <header className="flex items-center gap-2 text-sm font-medium">
      <BrandMark />
      {BRAND}
      <BuildChannelBadge />
    </header>
  );
}

/**
 * One button in both states: its width is the sidebar's, so it narrows from a row to a square with the sidebar, and its
 * height eases from 34px to 40px. The icon keeps its 12px inset, which centres it in the 40px square.
 */
function SearchTrigger({ collapsed }: { collapsed: boolean }) {
  return (
    <Tooltip
      content="Search (Ctrl+K)"
      side="right"
      disabled={!collapsed}
      render={
        <button
          type="button"
          data-kumo-component="SearchTrigger"
          aria-label={collapsed ? "Search" : undefined}
          aria-keyshortcuts="Control+K"
          onClick={() => setState({ paletteOpen: true })}
          className={cx(
            "flex h-[34px] w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-lg bg-kumo-control pr-1.5 pl-3 text-left text-base text-kumo-subtle ring ring-kumo-line transition-[height] hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none",
            "group-data-[icons]/sidebar:h-10",
            EASE,
          )}
        >
          <MagnifyingGlassIcon size={16} className="shrink-0" />
          <span className={cx("flex w-[calc(var(--sidebar-width)-61px)] shrink-0 items-center gap-2.5", FADE)}>
            <span className="flex-1">Search</span>
            <Keys keys="Ctrl+K" />
          </span>
        </button>
      }
    />
  );
}

function AccountMenu({ collapsed }: { collapsed: boolean }) {
  const me = useStore((s) => s.me);
  const trigger = (
    <button
      type="button"
      className={cx(
        "flex h-9 w-full items-center overflow-hidden rounded-lg px-2 text-left text-base font-medium text-kumo-default transition-[padding] hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none",
        "group-data-[icons]/sidebar:px-1.5",
        EASE,
      )}
      aria-label="Account menu"
    >
      <Avatar initials={me?.initials ?? "?"} />
      {/* Keep the label at its expanded width while the button clips it during collapse. */}
      <span className={cx("ml-2.5 flex w-[calc(var(--sidebar-width)-var(--footer-actions-width)-67px)] shrink-0 items-center gap-2.5", FADE)}>
        <span className="flex-1 truncate">{me?.name ?? "Account"}</span>
        <CaretUpIcon size={14} className="shrink-0 text-kumo-subtle" />
      </span>
    </button>
  );
  return (
    <DropdownMenu>
      <Tooltip content={me?.name ?? "Account"} side="right" disabled={!collapsed} render={<DropdownMenu.Trigger render={trigger} />} />
      <DropdownMenu.Content side={collapsed ? "right" : "top"} align={collapsed ? "end" : "start"} className="w-60">
        <div className="flex items-center gap-2.5 px-2 py-2">
          <Avatar initials={me?.initials ?? "?"} />
          <div className="grid min-w-0 gap-0.5">
            <span className="truncate text-base text-kumo-default">{me ? me.username || me.name : "Not signed in"}</span>
            {me && (
              <span className="flex flex-wrap items-center gap-1.5">
                <RoleBadge role={me.role} />
                <AccessCountdown expiresAt={me.expiresAt} />
              </span>
            )}
          </div>
        </div>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={<UserGearIcon />} onClick={() => navigate("/settings/account")}>
          Account
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={<SignOutIcon />} onClick={() => actions.signOut()}>
          Sign out
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

/** A label that keeps its open width (see EASE) and is cut off with an ellipsis only when it is really too long. */
const Label = ({ children }: { children: ReactNode }) => <span className={cx("block w-[calc(var(--sidebar-width)-5rem)] shrink-0 truncate", FADE)}>{children}</span>;

function AppSidebar() {
  const name = useStore(s => s.server.instance_name);
  const { path } = useLocation();
  const devices = useStore((s) => s.devices);
  const collapsed = useCollapsed();
  const waiting = useStore((s) => s.waiting);
  const admin = useStore((s) => isAdmin(s.me));
  const pinned = devices.filter((d) => d.pinned);
  const onSettings = path.startsWith("/settings");
  const brand = name || BRAND;
  // The update check is the owner's. The server refuses it for members.
  return (
    <Sidebar data-icons={collapsed ? "" : undefined}>
      <Sidebar.Header className="h-[58px] border-b border-kumo-line px-4">
        <Tooltip
          content={brand}
          side="right"
          disabled={!collapsed}
          render={
            <a
              href="/devices"
              aria-label={collapsed ? brand : undefined}
              onClick={(e) => (e.preventDefault(), navigate("/devices"))}
              className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-md text-base font-semibold text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none"
            >
              <BrandMark />
              {/* 64px is the 16px of padding on both sides, the mark and the gap after it. */}
              <span className={cx("flex w-[calc(var(--sidebar-width)-64px)] shrink-0 items-center gap-2", FADE)}>
                <span className="truncate">{brand}</span>
                <BuildChannelBadge />
              </span>
            </a>
          }
        />
      </Sidebar.Header>
      <Sidebar.Content>
        <div className="pb-3">
          <SearchTrigger collapsed={collapsed} />
        </div>
        <Sidebar.Group>
          <Sidebar.Menu>
            {nav.map((n) => (
              <Sidebar.MenuButton key={n.href} href={n.href} icon={n.icon} tooltip={n.label} active={n.match.some((m) => path === m || path.startsWith(m + "/"))}>
                <Label>
                  {n.label}
                  {n.href === "/users" && waiting > 0 && <span className="ml-2"><Badge variant="primary">{waiting}<span className="sr-only"> waiting for approval</span></Badge></span>}
                </Label>
              </Sidebar.MenuButton>
            ))}
          </Sidebar.Menu>
        </Sidebar.Group>
        {pinned.length > 0 && (
          <Sidebar.Group>
            {/* The heading and the divider share one box that eases between their heights, and cross-fade. */}
            <div className={cx("relative h-[42px] transition-[height]", "group-data-[icons]/sidebar:h-[17px]", EASE)}>
              <div className={cx("absolute inset-x-0 bottom-1.5 pl-3 text-xs font-medium text-kumo-subtle transition-[opacity,visibility]", "group-data-[icons]/sidebar:invisible", "group-data-[icons]/sidebar:opacity-0", EASE)}>Pinned</div>
              <div role="separator" className={cx("invisible absolute inset-x-1 top-2 h-px bg-kumo-line opacity-0 transition-[opacity,visibility]", "group-data-[icons]/sidebar:visible", "group-data-[icons]/sidebar:opacity-100", EASE)} />
            </div>
            <Sidebar.Menu>
              {pinned.map((d) => (
                <Sidebar.MenuButton key={d.id} href={`/devices/${d.id}`} icon={deviceIcon(d.type)} tooltip={d.name} active={path === `/devices/${d.id}` || path === `/devices/${d.id}/settings`}>
                  <Label>{d.name}</Label>
                </Sidebar.MenuButton>
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        )}
      </Sidebar.Content>
      {/* Reserve 40px per action (36px plus a 4px gap) in the expanded row. */}
      <Sidebar.Footer className={cx("h-auto items-start border-t border-kumo-line", admin ? "[--footer-actions-width:80px]" : "[--footer-actions-width:40px]")}>
        <div className={cx("relative h-9 w-[calc(var(--sidebar-width)-17px)] shrink-0 transition-[height]", admin ? "group-data-[icons]/sidebar:h-29" : "group-data-[icons]/sidebar:h-19", EASE)}>
          <div className={cx("absolute top-0 left-0 h-9 w-[calc(100%-var(--footer-actions-width))] transition-[width]", "group-data-[icons]/sidebar:w-9", EASE)}>
            <AccountMenu collapsed={collapsed} />
          </div>
          <div className={cx("absolute top-0 left-[calc(100%-var(--footer-actions-width)+4px)] size-9 transition-[left,top]", "group-data-[icons]/sidebar:top-10 group-data-[icons]/sidebar:left-0", EASE)}>
            <Tooltip
              content="Settings"
              side={collapsed ? "right" : undefined}
              render={
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label="Settings"
                  aria-current={onSettings ? "page" : undefined}
                  className={cx(onSettings && "bg-kumo-tint")}
                  icon={<GearSixIcon />}
                  onClick={() => navigate("/settings")}
                />
              }
            />
          </div>
          {admin && <div className={cx("absolute top-0 left-[calc(100%-36px)] size-9 transition-[left,top]", "group-data-[icons]/sidebar:top-20 group-data-[icons]/sidebar:left-0", EASE)}>
            <UpdateButton tooltipSide={collapsed ? "right" : undefined} />
          </div>}
        </div>
      </Sidebar.Footer>
    </Sidebar>
  );
}

/** Opens and closes the sidebar: icons only on a desktop, the sheet on a phone. A button, so the keyboard reaches it. */
function SidebarToggle() {
  const { open, openMobile, isMobile } = useSidebar();
  const expanded = isMobile ? openMobile : open;
  return <Tooltip content={expanded ? "Collapse sidebar" : "Expand sidebar"} disabled={isMobile} render={<Sidebar.Trigger />} />;
}

/** The path of the page shown before this one, so a page reached by navigating (not the first load) can take focus. */
let shownPath: string | null = null;

/** Says when the page shows old data because the server can't be reached, and when it was last updated. */
function StaleBanner() {
  const since = useStaleSince();
  if (!since) return null;
  return (
    <Banner
      variant="alert"
      title="Can't reach Remote right now"
      description={`Last loaded at ${formatTime(since)}. It updates once the connection is back.`}
      action={<Button size="sm" onClick={() => location.reload()}>Reload</Button>}
    />
  );
}

export function AppShell({ crumbs, children }: { crumbs: Crumb[]; children: ReactNode }) {
  const name = useStore(s => s.server.instance_name);
  const endsAt = useStore(s => s.me?.expiresAt);
  const title = crumbs[crumbs.length - 1]?.label;
  const { path } = useLocation();
  // Settings pages read as one centred column. 864px is the 800px column plus the page padding.
  // A device's settings are one of its tabs, so they keep the width of the others and the header stays where it is.
  const narrow = /^\/settings(\/(account|server|diagnostics))?$/.test(path);
  // Read once per page, so a page that opens in the remembered state doesn't animate into it.
  const [startOpen] = useState(() => !storedCollapsed());
  useEffect(() => {
    document.title = title ? `${title} | ${BRAND}` : BRAND;
  }, [title]);
  // After moving to another page, the new heading takes focus so keyboard and screen reader users start there. Only
  // when focus was lost with the old page, never taken from something the person is using.
  useEffect(() => {
    const moved = shownPath !== null && shownPath !== path;
    shownPath = path;
    if (!moved || (document.activeElement && document.activeElement !== document.body)) return;
    const heading = document.querySelector<HTMLElement>("#main h1");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }, [path]);
  return (
    <Sidebar.Provider defaultOpen={startOpen} onOpenChange={(open) => keepCollapsed(!open)} mobileBreakpoint={768} className="h-svh">
      <AppSidebar />
      <div className="flex h-svh min-w-0 flex-1 flex-col bg-kumo-canvas">
        <a href="#main" className="sr-only rounded-md bg-kumo-base px-3 py-2 text-base text-kumo-default focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:ring-2 focus:ring-kumo-brand"
          onClick={(e) => { e.preventDefault(); const main = document.getElementById("main"); main?.focus(); }}>Skip to content</a>
        <header className="flex h-[58px] shrink-0 items-center gap-1 border-b border-kumo-line px-3">
          <SidebarToggle />
          {/* On a phone the server's name gives way to the page's place when there is more than one crumb. */}
          <div className={cx("min-w-0 items-center gap-2 md:hidden", crumbs.length > 1 ? "hidden" : "flex")}>
            <span className="truncate text-sm font-medium">{name || BRAND}</span>
            <BuildChannelBadge />
          </div>
          <LinkProvider component={BreadcrumbAnchor}>
            <Breadcrumbs className="[&_a]:rounded-sm [&_a:hover]:underline [&_a:focus-visible]:underline">
              {crumbs.map((c, i) => {
                const last = i === crumbs.length - 1;
                // A crumb that names no page links to the matching part of the address, so every segment is a real link.
                const href = c.href ?? (last ? path : "/" + path.split("/").filter(Boolean).slice(0, i + 1).join("/"));
                // Below 768px only the parent and the current page show, so the current page is never cut off.
                const early = i < crumbs.length - 2;
                return (
                  <span key={i} className={early ? "hidden md:contents" : "contents"}>
                    {i > 0 && <span className={i === crumbs.length - 2 ? "hidden md:contents" : "contents"}><Breadcrumbs.Separator /></span>}
                    <span aria-current={last ? "page" : undefined} className={cx("flex min-w-0 items-center", last && "font-medium [&_a]:text-kumo-default")}>
                      <Breadcrumbs.Link href={href}>{c.label}</Breadcrumbs.Link>
                    </span>
                  </span>
                );
              })}
            </Breadcrumbs>
          </LinkProvider>
          {/* An account with an end date sees the countdown wherever it goes. The Owner never has one. */}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {endsAt && <AccessCountdown expiresAt={endsAt} />}
            <NotificationBell />
          </div>
        </header>
        <main id="main" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto focus:outline-none">
          <div className={cx("mx-auto grid w-full grid-cols-[minmax(0,1fr)] gap-6 px-4 pt-6 pb-10 md:px-8", narrow ? "max-w-[864px]" : "max-w-[1100px]")}><StaleBanner />{children}</div>
        </main>
      </div>
    </Sidebar.Provider>
  );
}
