import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { ButtonGroup } from "@cloudflare/kumo/components/button-group";
import { MenuAction } from "./menu-action";
import { Tip } from "./tip";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { CaretDownIcon, PowerIcon } from "@phosphor-icons/react";
import { accessLabel, mainAccess, otherAccess } from "../lib/access";
import type { Access, Device } from "../lib/types";
import { connectModeUnavailable, connectUnavailable, startConnect } from "../pages/connect";

import { isMine, useStore } from "../lib/store";
import { ConfirmDialog } from "./common";

export function ConnectButton({ device, allowTakeover = false }: { device: Device; allowTakeover?: boolean }) {
  // The session in control of the device: someone who manages it and asks for more than View only may take it over. Anyone
  // else, or View only, joins the running stream as a viewer.
  const session = useStore(s => allowTakeover && device.manages && s.sessions.find(v => v.deviceId === device.id && v.seat === "control") || undefined);
  const [takeover, setTakeover] = useState<{ sessionId: string; access: Access }>();
  const mine = !!session && isMine(session);
  const unavailable = connectUnavailable(device, !!session);
  const connect = (access: Access) => {
    if (device.status === "connected" && session && access !== "view") setTakeover({ sessionId: session.id, access });
    else startConnect(device.id, access);
  };
  const main = mainAccess(device.access);
  const others = otherAccess(device);
  const label = `Connect to ${device.name} in ${accessLabel[main]} mode`;
  if (unavailable) return (
    <Tip content={unavailable}>
      <Button aria-disabled="true" aria-label={label} aria-description={unavailable} className="cursor-not-allowed justify-center opacity-50">Connect</Button>
    </Tip>
  );
  return (
    <>
      <ButtonGroup aria-label={`Connect to ${device.name}`}>
        <Button
          variant="primary"
          icon={<PowerIcon className="hidden sm:block" />}
          title={`Connect in ${accessLabel[main]} mode`}
          aria-label={label}
          className="grow justify-center"
          onClick={() => connect(main)}
        >
          Connect
        </Button>
        {others.length > 0 && (
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={<Button variant="primary" shape="square" icon={<CaretDownIcon />} aria-label={`Other ways to connect to ${device.name}`} />}
            />
            <DropdownMenu.Content align="end" className="w-64">
              {others.map(access => {
                const reason = connectModeUnavailable(device, access, !!session);
                return (
                  <MenuAction key={access} reason={reason} onClick={() => connect(access)}>
                    {accessLabel[access]}
                  </MenuAction>
                );
              })}
            </DropdownMenu.Content>
          </DropdownMenu>
        )}
      </ButtonGroup>
      <ConfirmDialog open={!!takeover} onOpenChange={open => !open && setTakeover(undefined)}
        title={mine ? "Move your session here?" : "End their session and connect?"}
        description={mine ? `You are already connected to ${device.name} in another window. That session ends when you connect here.`
          : `${session?.user || "Someone"} is connected to ${device.name}. Their session ends when you connect.`}
        confirm={mine ? "Move it here" : "End and connect"}
        onConfirm={() => takeover && startConnect(device.id, takeover.access, takeover.sessionId)} />
    </>
  );
}
