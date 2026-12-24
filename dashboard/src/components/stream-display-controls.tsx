import { useMemo, useState, type RefObject } from "react";
import { Select } from "@cloudflare/kumo/components/select";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { SelectWithCustom } from "@remote/ui/select-with-custom";
import { editDisplays, type ViewerStats } from "../lib/stream";
import { isOwnerAccount } from "../lib/owner";
import { actions, toasts, useStore } from "../lib/store";
import { toViewDisplays } from "../lib/monitor-displays";
import { orientationOf, orientationReasons, orientations, parseSize, sizeReason, sizedScreen, turnedScreen, type Orientation } from "../lib/display-modes";
import { sessionFields } from "../lib/settings";
import type { SessionSettings } from "../lib/types";

const CUSTOM = "custom";
const sizeLabel = (w: number, h: number) => `${w} × ${h}`;

/** The display this stream shows, with the host's own record of it when this person may see it. */
export function useStreamedDisplay(deviceId: string, stats: ViewerStats | undefined) {
  const device = useStore(s => s.devices.find(d => d.id === deviceId));
  const me = useStore(s => s.me);
  const list = device?.displays;
  const displays = useMemo(() => toViewDisplays(list), [list]);
  const picked = stats?.displayId ?? device?.settings.displayId ?? -1;
  const display = picked === -1 ? displays.find(d => d.primary) ?? displays[0] : displays.find(d => d.id === String(picked));
  const offer = device?.health?.virtualDisplay;
  const screen = display ? offer?.screens?.find(s => s.stream === Number(display.id)) : undefined;
  // A virtual display is remade only by the owner, while the stream may change displays. The host checks again.
  const editReason = stats?.phase !== "Connected" ? "Connect to change this display."
    : !isOwnerAccount(me) ? "Only the owner can change a virtual display."
    : stats.permissions?.displays !== true ? "Display changes are not allowed."
    : !offer || offer.state === "unavailable" || offer.reason ? offer?.reason || "This host does not offer virtual displays."
    : !screen ? "This display's details are not available." : "";
  return { display, screen, remake: !!display?.virtual && !!screen && editReason === "", editReason };
}

/**
 * Resolution as a select with a Custom choice that shows its own box to the right. A size larger than the display is
 * streamed at that size (the host scales it), and on a virtual display the display itself is remade at it.
 */
export function ResolutionControl({ deviceId, stats, s, container }: {
  deviceId: string; stats: ViewerStats | undefined; s: SessionSettings; container: RefObject<HTMLElement | null>;
}) {
  const { display, screen, remake } = useStreamedDisplay(deviceId, stats);
  const [draft, setDraft] = useState<string>();
  const options = sessionFields.find(f => f.key === "stream_resolution")?.options ?? [];
  const items = Object.fromEntries(options.filter(([v]) => v !== CUSTOM).map(([v, label]) => [String(v), label]));
  if (s.stream_resolution === "fixed") items.fixed = "Fixed height";
  const saved = `${s.stream_custom_width} x ${s.stream_custom_height}`;
  const text = draft ?? saved;
  const parse = (value: string) => {
    const m = /^\s*(\d{1,5})\s*[x×]\s*(\d{1,5})\s*$/i.exec(value);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : undefined;
  };
  const problem = (value: string) => {
    const size = parse(value);
    return size ? sizeReason(size.width, size.height, remake) || undefined : "Enter a size such as 2560 x 1440.";
  };
  // The display itself, when it is a virtual one this person may remake.
  const remakeAt = (width: number, height: number) => {
    if (!remake || !screen || !display) return;
    const next = sizedScreen(screen, width, height);
    if (next.width === screen.width && next.height === screen.height) return;
    editDisplays(deviceId, { arrange: [next] });
    toasts.add({ title: `Setting ${display.label} to ${sizeLabel(next.width, next.height)}`, timeout: 4000 });
  };
  return (
    <SelectWithCustom label="Resolution" className="w-full" container={container}
      value={s.stream_resolution === CUSTOM ? CUSTOM : s.stream_resolution} items={items}
      onValueChange={next => {
        setDraft(undefined);
        actions.setSessionSetting(deviceId, "stream_resolution", next);
        const size = parseSize(next);
        if (size) remakeAt(size.width, size.height);
      }}
      custom={{
        type: "text", label: "Resolution, custom size", value: text, maxLength: 11, placeholder: "2560 x 1440",
        validate: problem,
        onChange: value => {
          setDraft(value);
          const size = parse(value);
          if (!size || problem(value)) return;
          actions.setSessionSetting(deviceId, "stream_custom_width", size.width);
          actions.setSessionSetting(deviceId, "stream_custom_height", size.height);
        },
        onBlur: () => {
          const size = draft === undefined ? undefined : parse(draft);
          if (size && !problem(draft!)) remakeAt(size.width, size.height);
          setDraft(undefined);
        },
      }} />
  );
}

/** Landscape or portrait. It starts as the display's own and only a virtual display can be turned. */
export function OrientationControl({ deviceId, stats, container }: { deviceId: string; stats: ViewerStats | undefined; container: RefObject<HTMLElement | null> }) {
  const { display, screen, remake, editReason } = useStreamedDisplay(deviceId, stats);
  const reasons = orientationReasons(display, editReason);
  const current = display ? orientationOf(display) : 0;
  const items = Object.fromEntries(orientations.map(o => [String(o.value), reasons[o.value]
    ? { label: o.label, disabled: true } : o.label]));
  // Kumo's options carry no tooltip, so the reason sits on the select.
  const reason = orientations.map(o => reasons[o.value]).find(Boolean);
  const select = (
    <Select aria-label="Orientation" className="w-full" container={container} disabled={!display} value={String(current)} items={items}
      onValueChange={next => {
        const orientation = Number(next) as Orientation;
        if (!remake || !screen || !display || orientation === current) return;
        editDisplays(deviceId, { arrange: [turnedScreen(screen, orientation)] });
        toasts.add({ title: `Turning ${display.label} to ${orientations[orientation].label.toLowerCase()}`, timeout: 4000 });
      }} />
  );
  return reason ? <Tooltip content={reason} side="bottom" render={<div className="w-full">{select}</div>} /> : select;
}

