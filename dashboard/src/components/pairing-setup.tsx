// Add device: one pairing code at a time, for Remote Connect on the computer being added. For this computer, "Pair on this
// device" opens it with a remote-host://pair link; for another one, the code is copied and pasted into Remote Connect. The code carries this dashboard's address and a one-time secret, works once for ten minutes, and
// is withdrawn when the dialog closes. It is never stored in the page beyond this dialog.
import { useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Select } from "@cloudflare/kumo/components/select";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { ArrowSquareOutIcon, DownloadSimpleIcon } from "@phosphor-icons/react";
import { backend, REMOVE_AFTER, type PairingSetup, type RemoveAfter } from "../lib/backend";
import { call } from "../lib/remote-backend";
import { isAdmin, isOwner, mainAccess } from "../lib/access";
import { AppLink } from "../lib/router";
import { openDialog, useStore } from "../lib/store";
import { connectUnavailable, startConnect } from "../pages/connect";
import { CopyButton } from "./common";

type SetupStatus = { status: "waiting"; expiresIn: number } | { status: "expired" | "failed" } | { status: "added"; deviceId: string };

/** The newest Remote Connect installer. */
export const HOST_DOWNLOAD = "https://github.com/useremote/connect/releases/latest/download/Remote-Connect-Setup-x64.exe";
/** How long "Pair on this device" waits for Remote Connect before offering the other ways. */
const OPEN_WAIT_MS = 4000;

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

type Where = "this" | "another";

function Download({ label = "Download Remote Connect" }: { label?: string }) {
  return (
    <a className="flex items-center gap-1.5 justify-self-start text-base text-kumo-link hover:underline" href={HOST_DOWNLOAD} target="_blank" rel="noreferrer">
      <DownloadSimpleIcon aria-hidden />{label}
    </a>
  );
}

export function PairingSetupProgress({ open, where: start, onClose }: { open: boolean; where: Where; onClose: () => void }) {
  const [where, setWhere] = useState<Where>(start);
  const shareable = useStore(s => isAdmin(s.me));
  const [request, setRequest] = useState(0);
  const [setup, setSetup] = useState<PairingSetup>();
  const [status, setStatus] = useState<SetupStatus>();
  const [error, setError] = useState("");
  const [unreachable, setUnreachable] = useState(false);
  const [removeAfter, setRemoveAfter] = useState<RemoveAfter>("never");
  const [removeError, setRemoveError] = useState("");
  // Pair on this device was chosen, and when Remote Connect didn't answer in time, the other ways show.
  const [opened, setOpened] = useState(false);
  const [notOpened, setNotOpened] = useState(false);
  const device = useStore(s => status?.status === "added" ? s.devices.find(d => d.id === status.deviceId) : undefined);
  const owner = useStore(s => isOwner(s.me));
  const access = device && mainAccess(device.access);
  const localAddress = /^(?:localhost\.?|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(location.hostname);
  const blocked = where === "another" && localAddress && !!setup && !setup.elsewhere;

  useEffect(() => {
    if (open) setWhere(start);
    else setRemoveAfter("never");
  }, [open, start]);

  useEffect(() => {
    if (!open) return;
    let closed = false;
    let id: string | undefined;
    let expiresAt = 0;
    let timer: ReturnType<typeof setTimeout>;
    setSetup(undefined);
    setStatus(undefined);
    setError("");
    setUnreachable(false);
    setOpened(false);
    setNotOpened(false);
    setRemoveError("");
    async function poll() {
      if (closed || !id) return;
      try {
        const result = await call<SetupStatus>("GET", "/api/devices/codes/" + id);
        if (closed) return;
        setUnreachable(false);
        setStatus(result);
        if (result.status === "added") void backend.refreshDashboard().catch(() => {});
        if (result.status !== "waiting") return;
      } catch {
        if (closed) return;
        setUnreachable(true);
        if (Date.now() >= expiresAt) {
          setStatus({ status: "expired" });
          return;
        }
      }
      timer = setTimeout(() => void poll(), 1000);
    }
    void backend.createPairingCode(removeAfter).then(next => {
      id = next.id;
      expiresAt = Date.now() + next.expiresIn * 1000;
      if (closed) {
        void backend.cancelPairingCode(id);
        return;
      }
      setSetup(next);
      setStatus({ status: "waiting", expiresIn: next.expiresIn });
      void poll();
    }, failure => {
      if (!closed) setError(failure instanceof Error ? failure.message : "Couldn't get a pairing code.");
    });
    return () => {
      closed = true;
      clearTimeout(timer);
      if (id) void backend.cancelPairingCode(id);
    };
  }, [open, request]);

  useEffect(() => {
    if (!opened) return;
    const timer = setTimeout(() => setNotOpened(true), OPEN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [opened]);

  const changeRemoveAfter = async (next: RemoveAfter) => {
    const before = removeAfter;
    setRemoveAfter(next);
    setRemoveError("");
    if (!setup || status?.status !== "waiting") return;
    try {
      await backend.setPairingRemoveAfter(setup.id, next);
    } catch (failure) {
      setRemoveAfter(before);
      setRemoveError(failure instanceof Error ? failure.message : "Couldn't change it.");
    }
  };

  const online = !!device?.health && device.status !== "offline";
  const unavailable = device && connectUnavailable(device);
  const waiting = status?.status === "waiting";
  const added = status?.status === "added";
  const progress = !status ? "" : waiting ? opened ? "Waiting for Remote Connect to pair" : "Waiting for Remote Connect"
    : added ? online ? "Online" : "Device added"
    : status.status === "expired" ? "Code expired or replaced" : "Pairing failed";

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5">
      {!added && <Tabs variant="segmented" indicatorClassName="motion-reduce:transition-none" value={where} onValueChange={value => setWhere(value === "another" ? "another" : "this")}
        tabs={[{ value: "this", label: "This computer", className: "flex-1 justify-center" },
          { value: "another", label: "Another computer", className: "flex-1 justify-center" }]} />}
      {!added && blocked && <Banner variant="alert" title="This address only works on this computer"
        description={'In Remote Server settings, turn on "Let devices on my home network connect directly" or connect your own domain. Then open the dashboard at its new address.'} />}
      {!added && where === "this" && (
        <div className="grid gap-3">
          <p className="text-base text-kumo-subtle">Install Remote Connect, then pair. It asks you to confirm the dashboard address.</p>
          <Download />
          {/* A link, so the browser hands it to Remote Connect. Nothing about it is sent anywhere else. */}
          {waiting && setup && (
            <LinkButton variant="primary" className="justify-self-start" icon={<ArrowSquareOutIcon />} href={setup.link}
              onClick={() => { setNotOpened(false); setOpened(true); }}>
              Pair on this device
            </LinkButton>
          )}
          {waiting && notOpened && (
            <div className="grid gap-1.5 rounded-lg bg-kumo-recessed p-4 ring ring-kumo-line" data-testid="setup-fallback">
              <p className="text-base font-medium">Remote Connect didn't open?</p>
              <p className="text-base text-kumo-subtle">Install it with the link above, then choose Pair on this device again.</p>
            </div>
          )}
        </div>
      )}
      {!added && where === "another" && !blocked && (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
          <p className="text-base text-kumo-subtle">On the other computer, install Remote Connect, choose Pair and paste this code. It works once.</p>
          <Download />
          {waiting && setup && (
            <div className="grid gap-1.5">
              <p className="text-base font-medium">Pairing code</p>
              <div className="flex items-center gap-2 rounded-lg bg-kumo-recessed px-3 py-2 ring ring-kumo-line">
                <span className="min-w-0 flex-1 select-all truncate font-mono text-sm" data-testid="setup-code" title="Pairing code">{setup.code}</span>
                <CopyButton text={setup.code} label="Copy pairing code" />
              </div>
            </div>
          )}
        </div>
      )}
      {!blocked && (waiting || !status) && !error && (
        <div className="grid gap-1.5">
          <Select label="Remove automatically after" className="w-full sm:w-56" items={REMOVE_AFTER} value={removeAfter}
            disabled={!setup} onValueChange={value => { if (typeof value === "string" && value in REMOVE_AFTER) void changeRemoveAfter(value as RemoveAfter); }} />
          <p className="text-sm text-kumo-subtle">{removeAfter === "never"
            ? "The device stays paired until you remove it."
            : "The device is removed after this time. Remote Connect asks its user before each connection."}</p>
          {removeError && <p role="alert" className="text-sm text-kumo-danger">{removeError}</p>}
        </div>
      )}
      {!blocked && <div role="status" className="grid gap-1.5">
        {progress && <div className="flex flex-wrap items-center gap-2">
          <Badge variant={online ? "success" : "neutral"}>{progress}</Badge>
          {added && device && <span className="min-w-0 break-all font-medium">{device.name}</span>}
        </div>}
        {!setup && !error && <p className="text-base text-kumo-subtle">Getting a pairing code</p>}
        {added && !online && <p className="text-base text-kumo-subtle">Keep Remote Connect open and connected. You can connect when the device comes online.</p>}
        {online && unavailable && <p className="text-base text-kumo-subtle">{unavailable}</p>}
        {waiting && unreachable && <p className="text-base text-kumo-subtle">Can't check pairing right now. Trying again automatically.</p>}
      </div>}
      {!blocked && waiting && <span role="timer" className="text-base text-kumo-subtle" data-testid="setup-expires">Code expires in {clock(status.expiresIn)}</span>}
      {added && device && (
        <div className="flex flex-wrap items-center gap-2">
          {online && !unavailable && access && (
            <Button variant="primary" onClick={() => { onClose(); startConnect(device.id, access); }}>Connect</Button>
          )}
          {shareable && <Button onClick={() => openDialog("share", { deviceId: device.id })}>Share with...</Button>}
        </div>
      )}
      {!blocked && error && <p role="alert" className="text-base text-kumo-danger">{error}</p>}
      {!blocked && (waiting || error || status?.status === "expired" || status?.status === "failed") && (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => setRequest(value => value + 1)}>Get a new code</Button>
          {owner && (error || status?.status !== "waiting" || unreachable) && (
            <AppLink className="text-kumo-link hover:underline" href="/settings/diagnostics" onClick={onClose}>Troubleshoot</AppLink>
          )}
        </div>
      )}
    </div>
  );
}
