import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import {
  DotsThreeIcon,
  FolderIcon,
  TerminalWindowIcon,
  GearIcon,
} from "@phosphor-icons/react";
import type { Device, DeviceType } from "../lib/types";
import { navigate } from "../lib/router";
import { actions, closeDialog, deviceById, useStore } from "../lib/store";
import { deviceIcons } from "../lib/icons";
import { ConfirmDialog, cx, req } from "./common";
import { DevicePowerDialog, DevicePowerItems } from "./device-power";
import { DeviceWakeDialog } from "./device-wake";
import { StepUpDialog } from "./confirm-identity";
import { PairingSetupProgress } from "./pairing-setup";
import { InviteDialog } from "./invite-dialog";
import { ShareDialog } from "./share-computer";

// ---------- features Remote doesn't have yet ----------

const NOT_AVAILABLE = "Not available yet in Remote.";

/**
 * A control that does nothing yet. It is disabled and says why on hover and keyboard focus.
 * Disabled elements fire no pointer events, so the tooltip hangs off a focusable wrapper.
 */
export function NotAvailable({ children, reason = NOT_AVAILABLE }: { children: React.ReactNode; reason?: string }) {
  return (
    <Tooltip content={reason} render={<span tabIndex={0} className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand" />}>
      {children}
    </Tooltip>
  );
}

// ---------- the More menu used in rows and the device header ----------

export function DeviceMenu({ device, trigger = "ghost" }: { device: Device; trigger?: "ghost" | "secondary" }) {
  if (!device.manages && !device.terminal && !device.fileTransfer) return null;
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant={trigger} shape="square" aria-label={`More actions for ${device.name}`} icon={<DotsThreeIcon />} />} />
      <DropdownMenu.Content align="end" className="max-h-[75dvh] w-64 overflow-y-auto">
        {/* The terminal page says whether this device allows it now (server/terminal.ts). */}
        {device.terminal && <DropdownMenu.Item icon={<TerminalWindowIcon />} onClick={() => navigate(`/devices/${device.id}/terminal`)}>
          Terminal
        </DropdownMenu.Item>}
        {(device.fileTransfer || device.manages) && <DropdownMenu.Item icon={<FolderIcon />} disabled={device.policy?.privacy.files === false} onClick={() => navigate(`/devices/${device.id}/files`)}>
          {device.policy?.privacy.files === false ? "Files (turned off for this device)" : "Files"}
        </DropdownMenu.Item>}
        {device.manages && <>
          <DropdownMenu.Separator />
          <DevicePowerItems device={device} />
          <DropdownMenu.Separator />
          <DropdownMenu.Item icon={<GearIcon />} onClick={() => navigate(`/devices/${device.id}/settings`)}>
            Device settings
          </DropdownMenu.Item>
        </>}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

// ---------- dialog host ----------

function useDialog(kind: string) {
  const dialog = useStore((s) => s.dialog);
  const open = dialog.kind === kind;
  return { open, payload: dialog.payload, onOpenChange: (o: boolean) => !o && closeDialog() };
}

function DialogHeader({ title, description }: { title: string; description?: string }) {
  return (
    <div className="grid gap-1.5">
      <Dialog.Title className="text-lg font-semibold">{title}</Dialog.Title>
      {description && <Dialog.Description className="text-base text-kumo-subtle">{description}</Dialog.Description>}
    </div>
  );
}

function Actions({ children }: { children: React.ReactNode }) {
  return <div className="flex justify-end gap-2">{children}</div>;
}

function DeviceConfirms() {
  const devices = useStore((s) => s.devices);
  const remove = useDialog("remove");
  const other = useStore((s) => s.otherDevices.find((d) => d.id === remove.payload.deviceId));
  const xd = devices.find((d) => d.id === remove.payload.deviceId) ?? deviceById(remove.payload.deviceId) ?? other;

  return (
    <>
      <ConfirmDialog
        {...remove}
        title={xd ? `Remove ${xd.name}?` : "Remove device?"}
        description="Any active session ends and everyone loses access. To use it again, pair it from Remote Connect."
        confirm="Remove device"
        onConfirm={() => {
          if (!xd) return;
          return actions.removeDevice(xd.id).then(ok => {
            if (ok && window.location.pathname.startsWith(`/devices/${xd.id}`)) navigate("/devices");
          });
        }}
      />
    </>
  );
}

// ---------- edit device ----------

function EditDeviceDialog() {
  const d = useDialog("edit-device");
  const device = useStore((s) => s.devices.find((x) => x.id === d.payload.deviceId));
  const [name, setName] = useState("");
  const [type, setType] = useState<DeviceType>("desktop");
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  useLayoutEffect(() => {
    if (d.open && device) {
      setName(device.name);
      setType(device.type);
    }
  }, [d.open]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = deviceIcons.findIndex((x) => x.type === type);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 5, ArrowUp: -5 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (i + step + deviceIcons.length) % deviceIcons.length;
    setType(deviceIcons[next].type);
    refs.current[next]?.focus();
  };

  return (
    <Dialog.Root open={d.open} onOpenChange={d.onOpenChange}>
      <Dialog size="lg" className="grid max-h-[calc(100dvh-2rem)] gap-6 overflow-y-auto p-6 sm:p-8">
        <DialogHeader title="Edit device" />
        <form
          id="edit-device"
          className="grid gap-5"
          onSubmit={async (e) => {
            e.preventDefault();
            if (device && (await actions.editDevice(device.id, name, type, device.organization))) closeDialog();
          }}
        >
          <Input label={req("Name")} value={name} onChange={(e) => setName(e.currentTarget.value)} required maxLength={60} />
          <div className="grid gap-1.5">
            <span id="icon-label" className="text-base font-medium text-kumo-default">
              Icon
            </span>
            <div role="radiogroup" aria-labelledby="icon-label" className="grid grid-cols-5 gap-2" onKeyDown={onKey}>
              {deviceIcons.map((opt, i) => {
                const selected = opt.type === type;
                const I = opt.icon;
                return (
                  <button
                    key={opt.type}
                    ref={(el) => {
                      refs.current[i] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setType(opt.type)}
                    className={cx(
                      "flex flex-col items-center gap-1.5 rounded-lg px-1 pt-3 pb-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand",
                      selected ? "bg-kumo-tint text-kumo-default ring-2 ring-kumo-brand" : "bg-kumo-base text-kumo-subtle ring ring-kumo-line hover:bg-kumo-tint",
                    )}
                  >
                    <I size={20} className="text-kumo-default" />
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </form>
        <Actions>
          <Button onClick={closeDialog}>Cancel</Button>
          <Button variant="primary" type="submit" form="edit-device">
            Save
          </Button>
        </Actions>
      </Dialog>
    </Dialog.Root>
  );
}

// ---------- add device, invite, revoke, disconnect ----------

function AddDeviceDialog() {
  const d = useDialog("add-device");
  return (
    <Dialog.Root open={d.open} onOpenChange={d.onOpenChange}>
      <Dialog size="lg" className="grid max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] gap-5 overflow-y-auto p-5 sm:p-8">
        <DialogHeader title="Add device" description="The device you add needs Remote Connect, a small app that lets it accept connections." />
        <PairingSetupProgress open={d.open} where={d.payload.where === "another" ? "another" : "this"} onClose={closeDialog} />
        <Actions><Button onClick={closeDialog}>Close</Button></Actions>
      </Dialog>
    </Dialog.Root>
  );
}

function SimpleConfirms() {
  const disconnect = useDialog("disconnect");
  const sessions = useStore((s) => s.sessions);
  const devices = useStore((s) => s.devices);
  const ses = sessions.find((s) => s.id === disconnect.payload.sessionId);
  const dev = devices.find((x) => x.id === ses?.deviceId);
  return (
    <>
      <ConfirmDialog
        {...disconnect}
        title={ses?.pending ? `Deny ${ses.user}'s connection request?` : `Disconnect ${ses?.user ?? "this session"}?`}
        description={ses?.pending
          ? `${ses.user} will need a new approval to connect to ${dev?.name ?? "the device"}.`
          : `Their session on ${dev?.name ?? "the device"} ends right away. They can connect again if they still have access.`}
        confirm={ses?.pending ? "Deny request" : "Disconnect"}
        onConfirm={() => actions.disconnect(disconnect.payload.sessionId)}
      />
    </>
  );
}

export function GlobalDialogs() {
  return (
    <>
      <DevicePowerDialog />
      <DeviceWakeDialog />
      <DeviceConfirms />
      <EditDeviceDialog />
      <AddDeviceDialog />
      <StepUpDialog />
      <InviteDialog />
      <ShareDialog />
      <SimpleConfirms />
    </>
  );
}
