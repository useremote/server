// A small History API router: no dependency, works with Kumo's LinkProvider.
import { forwardRef, useEffect, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** Asked before leaving a page with unsaved changes. It decides whether to go on, with `navigate(to, { leave: true })`. */
type Guard = (to: string) => void;
let guard: Guard | null = null;
let shown = typeof window === "undefined" ? "" : window.location.pathname + window.location.search;

/** Holds the page until `ask` lets go of it. Returns the function that removes it. */
export function guardPage(ask: Guard) {
  guard = ask;
  return () => {
    if (guard === ask) guard = null;
  };
}

if (typeof window !== "undefined") window.addEventListener("popstate", () => {
  const to = snapshot();
  if (guard && to !== shown) {
    // Back or Forward has already changed the address: put it back, then ask.
    window.history.pushState(null, "", shown);
    guard(to);
    return;
  }
  shown = to;
  notify();
});

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const snapshot = () => window.location.pathname + window.location.search;

export function useLocation() {
  const href = useSyncExternalStore(subscribe, snapshot);
  const url = new URL(href, window.location.origin);
  return { path: url.pathname.replace(/\/+$/, "") || "/", query: url.searchParams };
}

export function navigate(to: string, opts: { replace?: boolean; leave?: boolean } = {}) {
  if (to === snapshot()) return;
  if (guard && !opts.leave) return guard(to);
  window.history[opts.replace ? "replaceState" : "pushState"](null, "", to);
  shown = snapshot();
  window.scrollTo(0, 0);
  notify();
}

/** Matches `/devices/:id/settings` style patterns. Returns params or null. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) {
      // An address cut off in the middle of an escape matches nothing, so it shows "page not found".
      try { params[p[i].slice(1)] = decodeURIComponent(s[i]); } catch { return null; }
    } else if (p[i] !== s[i]) return null;
  }
  return params;
}

// Paths the gateway serves itself (other apps and API downloads), never the dashboard router.
const gateway = /^\/(mesh|luminal|moonlight)(\/|$)/;

function isInternal(href: string | undefined) {
  return !!href && href.startsWith("/") && !href.startsWith("//") && !gateway.test(href);
}

/** Anchor that navigates in-app for same-origin links and keeps modifier-click behaviour. */
export const AppLink = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string }>(function AppLink(
  { href, to: _to, onClick, target, download, ...rest },
  ref,
) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || !isInternal(href) || target === "_blank" || download != null) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href!);
  };
  return <a ref={ref} href={href} target={target} download={download} onClick={handle} {...rest} />;
});

/** Replaces the current route after render, never during it. */
export function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}
