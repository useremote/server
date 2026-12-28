// The one button a device offers: Wake while it is off and waking it can work, otherwise Connect. While Connect can't
// work it is dimmed and says what to do, for a device that is off as for one that is stopped.
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { SunHorizonIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import type { Device } from "../lib/types";
import { ConnectButton } from "./connect-button";
import { openWake } from "./device-wake";

export function DeviceAction({ device }: { device: Device }) {
  const offline = device.status === "offline";
  const [wakeable, setWakeable] = useState(false);
  useEffect(() => {
    setWakeable(false);
    if (!offline || !device.manages) return;
    let live = true;
    // The server says whether a wake packet can reach it now. No answer means no Wake.
    call<{ available: boolean }>("GET", `/api/devices/${device.id}/wake`).then(wake => live && setWakeable(wake.available), () => {});
    return () => void (live = false);
  }, [device.id, offline, device.manages]);
  if (offline && wakeable)
    return <Button icon={<SunHorizonIcon />} aria-label={`Wake ${device.name}`} onClick={() => openWake(device)}>Wake</Button>;
  return <ConnectButton device={device} allowTakeover />;
}
