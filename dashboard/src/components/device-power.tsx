// Restart, sleep and shut down in the device menu, and the dialog that confirms them (server/power.ts).
// The server offers only what the computer allows, so most items say why they are unavailable.
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { ArrowClockwiseIcon, MoonIcon, PowerIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import { toasts } from "../lib/store";
import type { Device } from "../lib/types";
import { DeviceWakeItem } from "./device-wake";
import { DialogClose, DismissibleBanner } from "./common";

type Action = "restart" | "sleep" | "shutdown";
type Availability = { available: boolean; reason?: string };
type PowerState = { actions: Record<Action, Availability> };

const ITEMS: { action: Action; label: string; icon: React.ReactElement }[] = [
  { action: "restart", label: "Restart", icon: <ArrowClockwiseIcon /> },
  { action: "sleep", label: "Sleep", icon: <MoonIcon /> },
  { action: "shutdown", label: "Shut down", icon: <PowerIcon /> },
];

const COPY: Record<Action, { title: (name: string) => string; body: (name: string) => string; confirm: string; done: (name: string) => string }> = {
  restart: {
    title: name => `Restart ${name}?`,
    body: name => `Restarting ${name} disconnects anyone using it from elsewhere. Apps with unsaved work can delay the restart.`,
    confirm: "Restart",
    done: name => `${name} is restarting`,
  },
  sleep: {
    title: name => `Put ${name} to sleep?`,
    body: name => `Putting ${name} to sleep disconnects anyone using it from elsewhere. Someone at the computer will need to wake it.`,
    confirm: "Sleep",
    done: name => `${name} is going to sleep`,
  },
  shutdown: {
    title: name => `Shut down ${name}?`,
    body: name => `Shutting down ${name} disconnects anyone using it from elsewhere. Someone at the computer will need to turn it back on.`,
    confirm: "Shut down",
    done: name => `${name} is shutting down`,
  },
};

// ---------- which dialog is open ----------
// Kept here rather than in the app store, so the dialog survives the menu closing.

type Target = { open: boolean; deviceId: string; name: string; action: Action };
let target: Target = { open: false, deviceId: "", name: "", action: "restart" };
const listeners = new Set<() => void>();
function setTarget(next: Target) {
  target = next;
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

/** A disabled power action with its reason visible in the menu. */
function Unavailable({ icon, label, reason }: { icon: React.ReactElement; label: string; reason: string }) {
  const id = useId();
  return (
    <DropdownMenu.Item icon={icon} disabled aria-label={label} aria-describedby={id} className="data-disabled:!opacity-100">
      <span className="grid gap-0.5 whitespace-normal text-kumo-subtle">
        <span>{label}</span>
        <span id={id}>{reason}</span>
      </span>
    </DropdownMenu.Item>
  );
}

/** The power items of the device menu. Mounted each time the menu opens, so availability is always current. */
export function DevicePowerItems({ device }: { device: Device }) {
  const [state, setState] = useState<PowerState | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let live = true;
    call<PowerState>("GET", `/api/devices/${device.id}/power`).then(
      s => live && setState(s),
      e => live && setProblem(e instanceof Error ? e.message : "Couldn't check this device."),
    );
    return () => void (live = false);
  }, [device.id]);
  return (
    <>
      {ITEMS.map(({ action, label, icon }) => {
        const a = state?.actions[action];
        if (!a?.available)
          return <Unavailable key={action} icon={icon} label={label} reason={a?.reason ?? (problem || "Checking this device")} />;
        return (
          <DropdownMenu.Item key={action} icon={icon} onClick={() => setTarget({ open: true, deviceId: device.id, name: device.name, action })}>
            {label}
          </DropdownMenu.Item>
        );
      })}
      <DeviceWakeItem device={device} />
    </>
  );
}

/**
 * Confirms one action. Opening it asks the server for a single-use confirmation, and only the button here
 * spends it. The computer still decides, and its answer is shown.
 */
export function DevicePowerDialog() {
  const t = useSyncExternalStore(subscribe, () => target);
  const [prepared, setPrepared] = useState<{ target: Target; intent: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const copy = COPY[t.action];
  const intent = prepared?.target === t ? prepared.intent : "";

  useEffect(() => {
    if (!t.open) return;
    let live = true;
    setPrepared(undefined);
    setError("");
    setBusy(false);
    call<{ intent: string }>("POST", `/api/devices/${t.deviceId}/power/intents`, { action: t.action }).then(
      r => live && setPrepared({ target: t, intent: r.intent }),
      e => live && setError(e instanceof Error ? e.message : "Couldn't prepare the request."),
    );
    return () => void (live = false);
  }, [t]);

  const close = () => setTarget({ ...target, open: false });
  const run = async () => {
    if (!intent || busy) return;
    setBusy(true);
    setPrepared(undefined);
    setError("");
    try {
      await call("POST", `/api/devices/${t.deviceId}/power`, { intent, action: t.action, confirm: true });
      close();
      toasts.add({ title: copy.done(t.name), timeout: 5000 });
    } catch (e) {
      // The confirmation is used up either way: a retry needs a new dialog.
      setError(e instanceof Error ? e.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root role="alertdialog" open={t.open} onOpenChange={o => !o && !busy && close()}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{copy.title(t.name)}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">{copy.body(t.name)}</Dialog.Description>
        </div>
        <DismissibleBanner show={!!error} variant="error" size="sm" title={t.action === "sleep" ? `Couldn't put ${t.name} to sleep` : `Couldn't ${copy.confirm.toLowerCase()} ${t.name}`} description={error} />
        <div className="flex justify-end gap-2">
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="destructive" loading={busy} disabled={!intent} onClick={run}>
            {copy.confirm}
          </Button>
        </div>
        <DialogClose disabled={busy} />
      </Dialog>
    </Dialog.Root>
  );
}
