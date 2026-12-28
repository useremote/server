import { useId, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { ButtonGroup } from "@cloudflare/kumo/components/button-group";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { CaretDownIcon, PowerIcon } from "@phosphor-icons/react";
import { accessLabel, mainAccess, otherAccess } from "../lib/access";
import type { Access, Device } from "../lib/types";
import { connectModeUnavailable, connectUnavailable, startConnect } from "../pages/connect";

import { isMine, useStore } from "../lib/store";
import { ConfirmDialog } from "./common";

export function ConnectButton({ device, allowTakeover = false }: { device: Device; allowTakeover?: boolean }) {
  const hintId = useId();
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
  const variant = unavailable ? "secondary" : "primary";
  return (
    <>
      <ButtonGroup aria-label={`Connect to ${device.name}`}>
        <Button
          variant={variant}
          icon={<PowerIcon className="hidden sm:block" />}
          disabled={!!unavailable}
          title={unavailable ?? `Connect in ${accessLabel[main]} mode`}
          aria-label={`Connect to ${device.name} in ${accessLabel[main]} mode`}
          aria-describedby={unavailable ? hintId : undefined}
          onClick={() => connect(main)}
        >
          Connect
          <span id={hintId} className="sr-only">
            {unavailable}
          </span>
        </Button>
        {others.length > 0 && !unavailable && (
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={<Button variant={variant} shape="square" icon={<CaretDownIcon />} aria-label={`Other ways to connect to ${device.name}`} />}
            />
            <DropdownMenu.Content align="end" className="w-64">
              {others.map(access => {
                const reason = connectModeUnavailable(device, access, !!session);
                return (
                  <DropdownMenu.Item key={access} disabled={!!reason} className={reason ? "data-disabled:!opacity-100" : undefined} onClick={() => connect(access)}>
                    <span className="grid gap-0.5 whitespace-normal">
                      <span className={reason ? "text-kumo-subtle" : undefined}>{accessLabel[access]}</span>
                      {reason && <span className="text-base text-kumo-subtle">{reason}</span>}
                    </span>
                  </DropdownMenu.Item>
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
