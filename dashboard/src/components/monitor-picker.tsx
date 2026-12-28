import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Select } from "@cloudflare/kumo/components/select";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { CheckIcon, MonitorIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { SelectWithCustom } from "@remote/ui/select-with-custom";
import type { Screen, ViewDisplay } from "@remote/shared/displays";
import { selectDisplay, editDisplays } from "../lib/stream";
import { groupDisplays, toViewDisplays } from "../lib/monitor-displays";
import { HZ_MAX, HZ_MIN, orientationOf, orientations, refreshReason, sizeFor, sizeReason, sizedScreen, turnedScreen, type Orientation } from "../lib/display-modes";
import { isOwnerAccount } from "../lib/owner";
import { commonSizes } from "../lib/settings";
import { toasts, useStore } from "../lib/store";
import type { Health } from "../lib/types";
import { DialogClose } from "./common";

const CUSTOM = "custom";
const REFRESH_RATES = [30, 60, 75, 90, 120, 144, 165, 240];

const parseCustom = (value: string) => {
  const m = /^\s*(\d{1,5})\s*[x×]\s*(\d{1,5})\s*$/i.exec(value);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : undefined;
};

/** The edits of one virtual display: size, refresh rate and orientation. */
function EditDisplayForm({ screen, label, onCancel, onApply }: {
  screen: Screen; label: string; onCancel: () => void; onApply: (next: Screen) => void;
}) {
  const portal = useRef<HTMLDivElement>(null);
  // Sizes are named long side first, whichever way the display is turned.
  const now = sizeFor(screen.width, screen.height, 0);
  const nowName = `${now.width}x${now.height}`;
  const nowOrientation = orientationOf(screen);
  const [size, setSize] = useState(nowName);
  const [draft, setDraft] = useState(`${now.width} x ${now.height}`);
  const [rate, setRate] = useState(String(screen.hz));
  const [hzDraft, setHzDraft] = useState(String(screen.hz));
  const [orientation, setOrientation] = useState<Orientation>(nowOrientation);
  const custom = size === CUSTOM;
  const picked = custom ? parseCustom(draft) : (() => {
    const [w, h] = size.split("x").map(Number);
    return { width: w, height: h };
  })();
  const problem = custom ? (picked ? sizeReason(picked.width, picked.height, true) || undefined : "Enter a size such as 2560 x 1440.") : undefined;
  // A rate typed in is a whole number of hertz in the host's bounds. The display's own rate stays on offer as it is.
  const customHz = rate === CUSTOM;
  const hz = customHz ? hzDraft.trim() : rate;
  const hzProblem = customHz ? (/^\d{1,4}$/.test(hz) ? refreshReason(Number(hz)) || undefined : `Enter a whole number from ${HZ_MIN} to ${HZ_MAX}.`) : undefined;
  const sizes = Object.fromEntries(commonSizes.map(([v, text]) => [String(v), text]));
  if (!sizes[nowName]) sizes[nowName] = `${now.width} × ${now.height}`;
  const rates = Object.fromEntries([...new Set([...REFRESH_RATES, screen.hz])].sort((a, b) => a - b).map(n => [String(n), `${n} Hz`]));
  const changed = (Number(hz) !== screen.hz && !hzProblem) || orientation !== nowOrientation ||
    (picked && (picked.width !== now.width || picked.height !== now.height) && !problem);
  const apply = () => {
    if (!picked || problem || hzProblem) return;
    let next = sizedScreen(screen, picked.width, picked.height);
    if (orientation !== nowOrientation) next = turnedScreen(next, orientation);
    onApply({ ...next, hz: Number(hz) });
  };
  return (
    <div className="grid gap-5">
      <div>
        <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Edit {label}</Dialog.Title>
        {/* The menus stay inside the dialog's focus boundary. */}
        <div ref={portal} className="relative z-10" />
      </div>
      <div className="grid gap-3">
        <div role="group" aria-label="Resolution" className="grid gap-1.5">
          <span aria-hidden className="text-sm text-kumo-default">Resolution</span>
          <SelectWithCustom label="Resolution" className="w-full" container={portal} value={size} items={sizes}
            onValueChange={setSize}
            custom={{ type: "text", label: "Resolution, custom size", value: draft, maxLength: 11, placeholder: "2560 x 1440", validate: v => {
              const s = parseCustom(v);
              return s ? sizeReason(s.width, s.height, true) || undefined : "Enter a size such as 2560 x 1440.";
            }, onChange: setDraft }} />
        </div>
        <div role="group" aria-label="Refresh rate" className="grid gap-1.5">
          <span aria-hidden className="text-sm text-kumo-default">Refresh rate</span>
          <SelectWithCustom label="Refresh rate" className="w-full" container={portal} value={rate} items={rates}
            onValueChange={setRate}
            custom={{ type: "number", label: "Refresh rate, custom", value: hzDraft, min: HZ_MIN, max: HZ_MAX, unit: "Hz",
              placeholder: "100", onChange: setHzDraft }} />
        </div>
        <div role="group" aria-label="Orientation" className="grid gap-1.5">
          <span aria-hidden className="text-sm text-kumo-default">Orientation</span>
          <Select aria-label="Orientation" className="w-full" container={portal} value={String(orientation)}
            items={Object.fromEntries(orientations.map(o => [String(o.value), o.label]))}
            onValueChange={v => { if (typeof v === "string") setOrientation(Number(v) as Orientation); }} />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="flex-1" />
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!changed || !!problem || !!hzProblem} onClick={apply}>Apply</Button>
      </div>
    </div>
  );
}

export function MonitorPicker({ id, selected, reason, offer }: {
  id: string; selected: number; reason: string; offer?: Health["virtualDisplay"];
}) {
  const me = useStore(s => s.me);
  const list = useStore(s => s.devices.find(d => d.id === id)?.displays);
  const displays = useMemo(() => toViewDisplays(list), [list]);
  const [armed, setArmed] = useState<string>();
  const [changing, setChanging] = useState(false);
  const reasonId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  // The display being edited stays set while the dialog closes, so its fields don't empty during the animation.
  const [editing, setEditing] = useState<{ stream: number; label: string }>();
  const [editOpen, setEditOpen] = useState(false);
  const { physical, virtual } = groupDisplays(displays);
  const screens = offer?.screens ?? [];
  // Only the owner adds or removes a virtual display (the dashboard and the host check it again), and only while the
  // stream may change displays. Everyone else is not offered the controls at all; the owner sees why they are off.
  const mayManage = isOwnerAccount(me) && !!offer;
  const disabled = reason || (changing ? "Changing displays." : "");
  const manageReason = disabled || offer?.reason || (!offer?.screens ? "This host does not offer virtual displays." :
    offer.state === "unavailable" ? "Virtual displays unavailable." : "");
  const apply = (change: "add" | { remove: number } | { arrange: Screen[] }) => {
    editDisplays(id, change);
    setChanging(true);
    window.setTimeout(() => setChanging(false), 2200);
  };
  const full = screens.length >= 64;
  const editScreen = editing ? screens.find(s => s.stream === editing.stream) : undefined;
  const rowFor = (d: ViewDisplay) => {
    const screen = screens.find(s => s.stream === Number(d.id));
    const only = screens.length < 2;
    const removeReason = manageReason || (only ? "Keep one display active." : "");
    const confirming = armed === d.id;
    const clear = () => { if (confirming) setArmed(undefined); };
    const remove = () => {
      if (!screen || removeReason) return;
      if (confirming) {
        setArmed(undefined);
        apply({ remove: screen.id });
      } else {
        setArmed(d.id);
      }
    };
    const showTools = d.virtual && mayManage && !!screen;
    const item = (
      <DropdownMenu.Item key={d.id} className="min-w-0 flex-1" icon={Number(d.id) === selected ? <CheckIcon /> : undefined}
        aria-current={Number(d.id) === selected ? "true" : undefined} disabled={!!disabled}
        aria-keyshortcuts={showTools && !removeReason ? "Delete" : undefined}
        onClick={() => selectDisplay(id, d.id)}
        onKeyDown={e => {
          if (showTools && e.key === "Delete" && !e.repeat) { e.preventDefault(); remove(); }
        }}>
        <span className="min-w-0 flex-1 truncate">{d.label}</span>
      </DropdownMenu.Item>
    );
    if (!showTools) return item;
    // The tools are buttons of their own beside the row, not inside it.
    return (
      <div key={d.id} data-monitor-row className="flex items-center gap-1 pr-1"
        onPointerLeave={e => { if (e.pointerType !== "touch") clear(); }}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) clear(); }}>
        {item}
        <Button variant="ghost" size="sm" shape="square" aria-label={`Edit ${d.label}`} title={manageReason || `Edit ${d.label}`}
          disabled={!!manageReason} icon={<PencilSimpleIcon />}
          onClick={() => { setArmed(undefined); setEditing({ stream: screen.stream ?? Number(d.id), label: d.label }); setMenuOpen(false); setEditOpen(true); }} />
        <Button variant="ghost" size="sm" shape="square" aria-label={confirming ? `Click again to delete ${d.label}` : `Delete ${d.label}`}
          title={removeReason || (confirming ? "Click again to delete" : `Delete ${d.label}`)}
          disabled={!!removeReason}
          icon={<TrashIcon weight={confirming ? "fill" : "regular"} className={confirming ? "text-kumo-danger" : undefined} />}
          onClick={remove} />
      </div>
    );
  };
  useEffect(() => {
    if (offer?.error) toasts.add({ title: offer.error, timeout: 6000 });
  }, [offer?.error]);
  useEffect(() => {
    if (armed === undefined) return;
    const timeout = window.setTimeout(() => setArmed(undefined), 3000);
    return () => window.clearTimeout(timeout);
  }, [armed]);
  const addReason = disabled || (offer?.driver === "failed" ?
    "The driver stopped. Restart it in Remote Connect on this computer." : manageReason) || (full ? "Host display limit reached." : "");
  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={open => { setMenuOpen(open); if (!open) setArmed(undefined); }}>
        <Tooltip content="Monitors" side="bottom" render={<DropdownMenu.Trigger render={<Button variant="ghost" shape="square" aria-label="Select monitor" icon={<MonitorIcon />} />} />} />
        <DropdownMenu.Content align="end" className="max-h-[75svh] w-72 overflow-y-auto">
          <DropdownMenu.Group>
            <DropdownMenu.Label>Monitors</DropdownMenu.Label>
            {displays.length > 1 && physical.length > 0 &&
              <DropdownMenu.Item icon={selected === -1 ? <CheckIcon /> : undefined} aria-current={selected === -1 ? "true" : undefined}
                disabled={!!disabled} onClick={() => selectDisplay(id, "-1")}>Primary monitor</DropdownMenu.Item>}
            {physical.map(rowFor)}
          </DropdownMenu.Group>
          {virtual.length > 0 && <>
            <DropdownMenu.Separator />
            <DropdownMenu.Group>
              <DropdownMenu.Label>Virtual displays</DropdownMenu.Label>
              {virtual.map(rowFor)}
            </DropdownMenu.Group>
          </>}
          {mayManage && <DropdownMenu.Separator />}
          {mayManage && <DropdownMenu.Item icon={<PlusIcon />} disabled={!!addReason} aria-describedby={addReason ? reasonId : undefined}
            onClick={() => apply("add")}>Add virtual display</DropdownMenu.Item>}
          {/* Why Add is off, in words, not only in a tooltip. */}
          {mayManage && addReason && <p id={reasonId} data-add-reason className="m-0 pb-1.5 pl-8 pr-3 text-sm text-kumo-subtle">
            {addReason}</p>}
          {offer?.error && <div role="alert" className="px-3 py-1 text-sm text-kumo-danger">{offer.error}</div>}
        </DropdownMenu.Content>
      </DropdownMenu>
      <Dialog.Root open={editOpen} onOpenChange={setEditOpen}>
        <Dialog size="sm" className="p-6">
          {editing && editScreen && <EditDisplayForm key={editing.stream} screen={editScreen} label={editing.label}
            onCancel={() => setEditOpen(false)}
            onApply={next => {
              setEditOpen(false);
              apply({ arrange: [next] });
              toasts.add({ title: `Updating ${editing.label}`, timeout: 4000 });
            }} />}
          <DialogClose />
        </Dialog>
      </Dialog.Root>
    </>
  );
}
