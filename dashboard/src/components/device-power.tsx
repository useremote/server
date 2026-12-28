// Restart, sleep and shut down in the device menu, and the dialog that confirms them (server/power.ts).
// The server offers only what the computer allows, with reasons for disabled actions.
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { MenuAction } from "./menu-action";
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

const COPY: Record<Action, { title: (name: string) => string; body: string; confirm: string; done: (name: string) => string }> = {
  restart: {
    title: name => `Restart ${name}?`,
    body: "Everyone connected will lose access until the computer restarts. Unsaved work can delay the restart.",
    confirm: "Restart",
    done: name => `${name} is restarting`,
  },
  sleep: {
    title: name => `Put ${name} to sleep?`,
    body: "This ends all remote sessions. Someone at the computer may need to wake it.",
    confirm: "Sleep",
    done: name => `${name} is going to sleep`,
  },
  shutdown: {
    title: name => `Shut down ${name}?`,
    body: "This ends all remote sessions. Someone at the computer may need to turn it back on.",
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

/** The power items of the device menu: Wake while the device is off, the others while it is on. */
export function DevicePowerItems({ device }: { device: Device }) {
  return device.status === "offline" ? <DeviceWakeItem device={device} /> : <PowerItems device={device} />;
}

/** Mounted each time the menu opens, so availability is always current. */
function PowerItems({ device }: { device: Device }) {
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
        const reason = a?.available ? undefined : a?.reason || problem || "Checking availability";
        return (
          <MenuAction key={action} icon={icon} reason={reason} onClick={() => setTarget({ open: true, deviceId: device.id, name: device.name, action })}>
            {label}
          </MenuAction>
        );
      })}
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
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{copy.title(t.name)}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">{copy.body}</Dialog.Description>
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
