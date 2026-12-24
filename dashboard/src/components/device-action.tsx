// The one button a device offers: Connect while it is on, Wake while it is off and waking it can work. An offline
// device never shows a Connect button that can't do anything.
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { SunHorizonIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import type { Device } from "../lib/types";
import { connectUnavailable } from "../pages/connect";
import { ConnectButton } from "./connect-button";
import { openWake } from "./device-wake";

export function DeviceAction({ device }: { device: Device }) {
  const offline = device.status === "offline";
  const [wakeable, setWakeable] = useState(false);
  useEffect(() => {
    setWakeable(false);
    if (!offline || !device.manages) return;
    let live = true;
    // The server says whether a wake packet can reach it now. No answer means no button.
    call<{ available: boolean }>("GET", `/api/devices/${device.id}/wake`).then(wake => live && setWakeable(wake.available), () => {});
    return () => void (live = false);
  }, [device.id, offline, device.manages]);
  if (offline)
    return wakeable ? (
      <Button icon={<SunHorizonIcon />} aria-label={`Wake ${device.name}`} onClick={() => openWake(device)}>Wake</Button>
    ) : null;
  const reason = connectUnavailable(device);
  return (
    <span className="grid justify-items-end gap-1">
      <ConnectButton device={device} allowTakeover />
      {reason && <span className="max-w-28 text-right text-sm sm:max-w-48 whitespace-normal text-kumo-subtle">{reason}</span>}
    </span>
  );
}
