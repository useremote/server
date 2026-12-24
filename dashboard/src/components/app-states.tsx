// States the whole app shares: the wait before the first page, and focus going back where it was after a dialog.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader } from "@cloudflare/kumo/components/loader";
import { useStore } from "../lib/store";
import { PageCenter } from "./common";

/** Nothing for a moment, so a quick start never flashes, then a quiet "Loading Remote". */
export function AppLoading() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 400);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  return (
    <PageCenter>
      <div role="status" className="flex items-center gap-3 text-base text-kumo-subtle">
        <Loader size="sm" aria-hidden />
        Loading Remote
      </div>
    </PageCenter>
  );
}

/** The element to return to: a menu item's own menu closes with the dialog's opening, so its trigger instead. */
function opener(): HTMLElement | null {
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) return null;
  if (active.closest("[role=menu]")) return document.querySelector<HTMLElement>('[aria-haspopup][aria-expanded="true"]');
  return active;
}

/**
 * Dialogs opened through the store (openDialog) have no trigger of their own, so once one closes, focus goes back to
 * whatever opened it. Only when focus was lost (on the page body), never taken from where the person moved it.
 */
export function DialogFocusReturn() {
  const kind = useStore((s) => s.dialog.kind);
  const from = useRef<HTMLElement | null>(null);
  const previous = useRef(kind);
  useLayoutEffect(() => {
    const was = previous.current;
    previous.current = kind;
    if (kind && !was) from.current = opener();
    if (!kind && was) {
      const target = from.current;
      from.current = null;
      // After the closing animation, when the dialog has given focus back (or lost it).
      const timer = setTimeout(() => {
        const lost = !document.activeElement || document.activeElement === document.body;
        if (!lost) return;
        if (target?.isConnected) target.focus();
        else if (was === "add-device") document.getElementById("add-computer")?.focus();
      }, 250);
      return () => clearTimeout(timer);
    }
  }, [kind]);
  return null;
}
