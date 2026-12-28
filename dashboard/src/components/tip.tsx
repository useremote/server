import { cloneElement, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { InfoIcon } from "@phosphor-icons/react";

type Trigger = ReactElement<Record<string, unknown>>;

/**
 * Kumo's tooltip for text a person can't find anywhere else, such as why something is off. A plain tooltip opens for a
 * mouse and for Tab only. This one also opens on a tap, and while the arrow keys are on it in a menu.
 */
export function Tip({ content, side, children }: { content: string; side?: "left" | "bottom"; children: Trigger }) {
  const [open, setOpen] = useState(false);
  const touch = useRef(false);
  return (
    <Tooltip content={content} side={side} open={open}
      // A tap ends in a click, which would close it again right away.
      onOpenChange={(next, details) => { if (next || !touch.current || details.reason !== "trigger-press") setOpen(next); }}
      render={cloneElement(children, {
        onPointerDown: (e: PointerEvent) => { touch.current = e.pointerType === "touch"; },
        // Scrolling ends in pointercancel, so only a real tap gets here.
        onPointerUp: (e: PointerEvent) => { if (e.pointerType === "touch") setOpen(o => !o); },
        onFocus: (e: FocusEvent) => { if ((e.currentTarget as HTMLElement).matches(":focus-visible")) setOpen(true); },
        onBlur: () => setOpen(false),
      })} />
  );
}

/** The small info button after a label. `about` names it: "About Latency". */
export function InfoTip({ about, tip, side }: { about: string; tip: string; side?: "left" | "bottom" }) {
  return <Tip content={tip} side={side}><Button variant="ghost" size="xs" shape="square" aria-label={about} className="pointer-coarse:-my-2.5"><InfoIcon className="size-4" /></Button></Tip>;
}

/** The label of a Kumo field, with the info button when there is something to say. */
export const tipLabel = (label: string, tip: string | undefined | false): ReactNode =>
  tip ? <span className="inline-flex items-center gap-1">{label}<InfoTip about={`About ${label}`} tip={tip} /></span> : label;
