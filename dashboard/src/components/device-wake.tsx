// Wake in the device menu, and the dialog that sends a Wake-on-LAN packet (server/wake.ts).
// The dialog says who sent the packet and never that the computer woke: it shows as online once it has.
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { SunHorizonIcon } from "@phosphor-icons/react";
import { WAKE_REQUIREMENTS } from "@remote/shared/wake";
import { call } from "../lib/remote-backend";
import { useStore } from "../lib/store";
import { formatTime } from "../lib/clock";
import type { Device } from "../lib/types";
import { DialogClose, DismissibleBanner } from "./common";

type Adapter = { mac: string; media: "wired" | "wifi" | "other"; network: string; magic: "enabled" | "disabled" | "unsupported" | "unknown"; armed: boolean | null };
type WakeState = {
  available: boolean;
  reason?: string;
  online: boolean;
  relays: { id: string; name: string }[];
  direct: boolean;
  info: { adapters: Adapter[]; fastStartup: boolean | null; updatedAt: string } | null;
  warnings: string[];
};
type Sent = { via: "relay" | "direct"; relay: { id: string; name: string } | null; packets: number; broadcast: string; sentAt: string };

const MEDIA: Record<Adapter["media"], string> = { wired: "Wired", wifi: "Wi-Fi", other: "Network" };
const MAGIC: Record<Adapter["magic"], string> = {
  enabled: "Wake on Magic Packet on",
  disabled: "Wake on Magic Packet off",
  unsupported: "Can’t wake the device",
  unknown: "Wake setting unknown",
};

// ---------- which dialog is open ----------
// Kept here rather than in the app store, so the dialog survives the menu closing.

type Target = { open: boolean; deviceId: string; name: string };
let target: Target = { open: false, deviceId: "", name: "" };
const listeners = new Set<() => void>();
function setTarget(next: Target) {
  target = next;
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export function openWake(device: Device) {
  setTarget({ open: true, deviceId: device.id, name: device.name });
}

/** The Wake item of the device menu. Offered for offline computers; the dialog explains whether it can work. */
export function DeviceWakeItem({ device }: { device: Device }) {
  const id = useId();
  if (device.status !== "offline") {
    const reason = `${device.name} is already on.`;
    return (
      <DropdownMenu.Item icon={<SunHorizonIcon />} disabled aria-label="Wake" aria-describedby={id} className="data-disabled:!opacity-100">
        <span className="grid gap-0.5 whitespace-normal text-kumo-subtle">
          <span>Wake</span>
          <span id={id}>{reason}</span>
        </span>
      </DropdownMenu.Item>
    );
  }
  return (
    <DropdownMenu.Item icon={<SunHorizonIcon />} onClick={() => openWake(device)}>
      Wake…
    </DropdownMenu.Item>
  );
}

const time = (iso: string) => formatTime(iso, true);

/** Checks whether a computer can be woken, sends the packet on request, and reports who sent it. */
export function DeviceWakeDialog() {
  const t = useSyncExternalStore(subscribe, () => target);
  const status = useStore(s => s.devices.find(d => d.id === t.deviceId)?.status);
  const [state, setState] = useState<{ target: Target; wake: WakeState }>();
  const [error, setError] = useState("");
  const [sent, setSent] = useState<Sent>();
  const [busy, setBusy] = useState(false);
  const wake = state?.target === t ? state.wake : undefined;

  useEffect(() => {
    if (!t.open) return;
    let live = true;
    setState(undefined);
    setError("");
    setSent(undefined);
    setBusy(false);
    call<WakeState>("GET", `/api/devices/${t.deviceId}/wake`).then(
      w => live && setState({ target: t, wake: w }),
      e => live && setError(e instanceof Error ? e.message : "Couldn't check this device."),
    );
    return () => void (live = false);
  }, [t]);

  const close = () => setTarget({ ...target, open: false });
  const send = async () => {
    if (!wake?.available || busy) return;
    setBusy(true);
    setError("");
    try {
      setSent(await call<Sent>("POST", `/api/devices/${t.deviceId}/wake`, { confirm: true }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  };

  const woke = !!sent && status !== undefined && status !== "offline";
  const sender = sent ? (sent.relay ? sent.relay.name : "the computer running Remote Server") : wake?.relays[0]?.name ?? (wake?.direct ? "the computer running Remote Server" : "");

  return (
    <Dialog.Root open={t.open} onOpenChange={o => !o && !busy && close()}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Wake {t.name}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">
            Another computer on the same network asks {t.name} to turn on. Starting can take a few minutes. It shows as online once it's ready.
          </Dialog.Description>
        </div>

        {!wake && !error && <p className="text-base text-kumo-subtle" role="status">Checking {t.name}…</p>}

        {wake && !sent && (
          wake.available ? (
            <p className="text-base text-kumo-default">
              {wake.direct
                ? "The computer running Remote Server wakes it."
                : <><span className="font-medium">{sender}</span> wakes it.</>}
            </p>
          ) : (
            <Banner variant="alert" size="sm" title={`Can’t wake ${t.name} now`} description={wake.reason} />
          )
        )}

        {sent && (
          <div role="status" className="grid gap-3">
            <Banner
              size="sm"
              title={`${sender[0]?.toUpperCase()}${sender.slice(1)} asked ${t.name} to wake at ${time(sent.sentAt)}`}
              description={woke
                ? `${t.name} is online now.`
                : `If it isn't online in a few minutes, look under "What waking needs" below.`}
            />
          </div>
        )}

        <DismissibleBanner show={!!error} variant="error" size="sm" title={`Couldn't wake ${t.name}`} description={error} />

        {!!wake?.warnings.length && (
          <div className="grid gap-1.5">
            <h3 className="text-base font-medium text-kumo-default">May stop it waking</h3>
            <ul className="grid list-disc gap-1 pl-5 text-base text-kumo-subtle">
              {wake.warnings.map(w => <li key={w}>{w}</li>)}
            </ul>
          </div>
        )}

        <details className="group text-base">
          <summary className="cursor-pointer rounded-md font-medium text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand">
            What waking needs
          </summary>
          <ul className="mt-1.5 grid list-disc gap-1 pl-5 text-kumo-subtle">
            {WAKE_REQUIREMENTS.map(r => <li key={r}>{r}</li>)}
          </ul>
          {wake?.info && (
            <div className="mt-4 grid gap-1.5">
              <h3 className="font-medium text-kumo-default">Last reported network</h3>
              <ul className="grid gap-1 text-kumo-subtle">
                {wake.info.adapters.map(a => (
                  <li key={a.mac}>
                    {MEDIA[a.media]} <span className="font-mono text-sm">{a.mac}</span> on {a.network}, {MAGIC[a.magic]}
                    {a.armed === false && " (not allowed to wake the device)"}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </details>

        <div className="flex justify-end gap-2">
          <Button onClick={close} disabled={busy}>
            {sent ? "Close" : "Cancel"}
          </Button>
          <Button variant="primary" icon={<SunHorizonIcon />} loading={busy} disabled={!wake?.available || woke} onClick={send}>
            {sent ? "Try again" : "Wake"}
          </Button>
        </div>
        <DialogClose disabled={busy} />
      </Dialog>
    </Dialog.Root>
  );
}
