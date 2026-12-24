import { BuildChannelBadge } from "../components/build-channel-badge";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { HandIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { backend, NotConnectedError } from "../lib/backend";
import { accessAtMost, accessLabel, isOwner } from "../lib/access";
import type { Access, ConnectPhase, Device } from "../lib/types";
import { AppLink, navigate } from "../lib/router";
import { deviceById, useStore } from "../lib/store";
import { deviceIcon } from "../lib/icons";
import { BRAND } from "../lib/brand";
import { PageCenter } from "../components/common";

export function connectUnavailable(device: Device, replacing = false) {
  if (device.status === "offline") return "This device is offline. Turn it on and check that Remote Connect is running on it.";
  if (device.health?.enabled === false) return "Open Remote Connect on this device and start sharing.";
  // A device in use is joined as a viewer, or taken over by someone who manages it and confirms (connect-button.tsx).
  void replacing;
  return undefined;
}

/** Why the computer itself doesn't offer this mode: its administrator chose a lower level there. */
export function hostLevelLimit(device: Device, access: Access) {
  const level = device.health?.level;
  if (level === "view" && access !== "view") return "This device allows View only at most. Change it in Remote Connect on it.";
  if (level === "control" && access === "full") return "This device allows Control at most. Change it in Remote Connect on it.";
  return undefined;
}

export function connectModeUnavailable(device: Device, access: Access, replacing = false) {
  const unavailable = connectUnavailable(device, replacing);
  if (unavailable) return unavailable;
  const accountAccess = device.accountAccess;
  if (accountAccess && !accessAtMost(access, accountAccess)) return `Your account allows ${accessLabel[accountAccess]} on this device.`;
  if (!accessAtMost(access, device.access)) {
    return hostLevelLimit(device, access) ?? (accountAccess
      ? `Remote Connect settings limit this device to ${accessLabel[device.access]}.`
      : `Your access to this device is ${accessLabel[device.access]}.`);
  }
}

let confirmedTakeover: { deviceId: string; access: Access; sessionId: string } | undefined;

let cameFrom: string | undefined;
/** Where leaving a session goes: the page Connect was chosen on, or the device's own page after a fresh load. */
export const leaveTarget = (id: string) => cameFrom ?? `/devices/${id}`;

/** Entry point for every Connect button and palette item. */
export function startConnect(id: string, access: Access, replaceSession?: string) {
  const device = deviceById(id);
  if (!device || connectModeUnavailable(device, access, !!replaceSession)) return;
  confirmedTakeover = replaceSession ? { deviceId: id, access, sessionId: replaceSession } : undefined;
  // Switching devices from a session keeps the place the first one was started from.
  if (!/^\/(connect|session)\//.test(window.location.pathname)) cameFrom = window.location.pathname + window.location.search;
  navigate(`/connect/${id}?access=${access}`);
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export function ConnectPage({ id, requestedAccess }: { id: string; requestedAccess: Access }) {
  const device = useStore((s) => s.devices.find((d) => d.id === id));
  const owner = useStore(s => isOwner(s.me));
  const [phase, setPhase] = useState<ConnectPhase>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    document.title = `Connecting to ${device?.name ?? "device"} | ${BRAND}`;
  }, [device?.name]);

  // The backend drives the phases. This page only shows them.
  useEffect(() => {
    const current = deviceById(id);
    if (!current) return;
    const confirmed = confirmedTakeover;
    confirmedTakeover = undefined;
    const replaceSession = confirmed?.deviceId === id && confirmed.access === requestedAccess ? confirmed.sessionId : undefined;
    const unavailable = connectModeUnavailable(current, requestedAccess, !!replaceSession);
    if (unavailable) {
      setError(unavailable);
      return;
    }
    const ctrl = new AbortController();
    setPhase("connecting");
    setError(null);
    backend
      .connect(id, requestedAccess, setPhase, ctrl.signal, replaceSession)
      .then(() => !ctrl.signal.aborted && navigate(`/session/${id}?access=${requestedAccess}`, { replace: true }))
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(e instanceof NotConnectedError ? "No backend is connected yet." : e instanceof Error ? e.message : String(e));
      });
    return () => ctrl.abort();
  }, [id, requestedAccess, attempt, !!device]);

  useEffect(() => {
    setSeconds(0);
    if (error) return;
    const tick = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(tick);
  }, [phase, error, attempt]);

  if (!device) {
    return (
      <Centered>
        <Text variant="heading" as="h1">
          This device isn't on the server any more
        </Text>
        <Button onClick={() => navigate("/devices")}>Back to devices</Button>
      </Centered>
    );
  }

  const DevIcon = deviceIcon(device.type);
  const unavailable = connectModeUnavailable(device, requestedAccess);
  const content = phase === "approval"
    ? {
      icon: <HandIcon size={24} />,
      title: "Waiting for approval",
      body: device.askFirst ? "Someone at this device needs to allow this connection in Remote Connect." : "Someone who manages this device needs to approve this connection.",
      timer: `${fmt(seconds)} so far`,
    }
    : {
      icon: <DevIcon size={24} />,
      title: `Connecting to ${device.name}`,
      body: "Starting an encrypted session…",
      timer: "",
    };

  if (error) {
    return (
      <Centered>
        <span className="flex size-12 items-center justify-center rounded-xl bg-kumo-base text-kumo-danger ring ring-kumo-line" aria-hidden>
          <WarningCircleIcon size={24} />
        </span>
        <div className="grid gap-1.5 text-center" role="alert">
          <Text as="h1" variant="heading">
            Couldn't connect to {device.name}
          </Text>
          <Text variant="secondary">{error}</Text>
          {owner && <AppLink className="text-kumo-link hover:underline" href="/settings/diagnostics">Troubleshoot</AppLink>}
        </div>
        <div className="flex gap-2">
          <Button onClick={() => navigate(`/devices/${device.id}`)}>Back</Button>
          <Button variant="primary" disabled={!!unavailable} title={unavailable} onClick={() => setAttempt((a) => a + 1)}>
            Try again
          </Button>
        </div>
      </Centered>
    );
  }

  return (
    <Centered>
      <span className="flex size-12 items-center justify-center rounded-xl bg-kumo-base text-kumo-default ring ring-kumo-line" aria-hidden>
        {content.icon}
      </span>
      <div className="grid gap-1.5 text-center">
        {/* Only the phase is announced. The ticking timer stays out of the live region. */}
        <div className="grid gap-1.5" role="status" aria-live="polite">
          <Text as="h1" variant="heading">
            {content.title}
          </Text>
          <Text variant="secondary">{content.body}</Text>
          <Text variant="secondary">{accessLabel[requestedAccess]}</Text>
        </div>
        <span className="h-5 text-base text-kumo-subtle tabular-nums">{content.timer}</span>
      </div>
      <div className="h-1.5 w-60 overflow-hidden rounded-full bg-kumo-fill" aria-hidden>
        <div className="h-full w-1/3 rounded-full bg-kumo-brand motion-safe:animate-[indeterminate_1.2s_ease-in-out_infinite]" />
      </div>
      <Button onClick={() => navigate(`/devices/${device.id}`)}>Cancel</Button>
    </Centered>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <PageCenter className="px-6">
      <div className="flex w-full flex-col items-center gap-5">
        <header className="flex items-center gap-2 text-sm font-medium">
          {BRAND}
          <BuildChannelBadge />
        </header>
        <div className="flex w-full max-w-md flex-col items-center gap-5">{children}</div>
      </div>
    </PageCenter>
  );
}
