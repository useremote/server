// Invite someone: which devices they get and whether they can control them. Role, extra permissions and an end time
// wait under Advanced. Only devices you manage can be shared, and choosing none makes an account with no access yet.
import { useLayoutEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Select } from "@cloudflare/kumo/components/select";
import { CaretDownIcon } from "@phosphor-icons/react";
import { isAdmin, isOwner, userAccessLabel } from "../lib/access";
import type { Device } from "../lib/types";
import { actions, closeDialog, useStore } from "../lib/store";
import { AccessEnd, type EndChoice } from "./access-end";
import { CopyableValue, DialogClose } from "./common";
import { tipLabel } from "./tip";

const NO_END: EndChoice = { touched: false, minutes: null, error: "" };

/** What a new User can be given besides viewing or controlling. All off until chosen. */
const inviteSwitches = [
  { key: "clipboard", label: "Copy and paste" },
  { key: "files", label: "Send and receive files", needsControl: true },
  { key: "terminal", label: "Terminal", needsControl: true },
] as const;
type InviteSwitch = (typeof inviteSwitches)[number]["key"];
const noSwitches: Record<InviteSwitch, boolean> = { clipboard: false, files: false, terminal: false };

/** A dropdown of checkboxes, one per device. Nothing is checked until someone chooses. */
function DevicePicker({ devices, value, onChange }: { devices: Device[]; value: string[]; onChange: (ids: string[]) => void }) {
  const chosen = devices.filter((x) => value.includes(x.id));
  const summary = chosen.length !== value.length ? "Device unavailable"
    : chosen.length === 0 ? "No devices"
    : chosen.length === 1 ? chosen[0]!.name : `${chosen.length} devices`;
  return (
    <div className="grid gap-1.5">
      <span id="invite-devices-label" className="text-base font-medium text-kumo-default">Devices</span>
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <button
              type="button"
              aria-labelledby="invite-devices-label invite-devices-value"
              disabled={devices.length === 0}
              className="flex h-9 w-full items-center justify-between gap-2 rounded-lg bg-kumo-control px-3 text-left text-base text-kumo-default ring ring-kumo-line focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none disabled:opacity-50"
            >
              <span id="invite-devices-value" className={chosen.length ? "truncate" : "truncate text-kumo-subtle"}>{summary}</span>
              <CaretDownIcon size={14} className="shrink-0 text-kumo-subtle" aria-hidden />
            </button>
          }
        />
        <DropdownMenu.Content align="start" className="max-h-72 min-w-(--anchor-width) overflow-y-auto">
          {devices.map((x) => (
            <DropdownMenu.CheckboxItem
              key={x.id}
              closeOnClick={false}
              checked={value.includes(x.id)}
              onCheckedChange={(on) => onChange(on ? [...value, x.id] : value.filter((id) => id !== x.id))}
            >
              {x.name}
            </DropdownMenu.CheckboxItem>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu>
    </div>
  );
}

export function InviteDialog() {
  const dialog = useStore((s) => s.dialog);
  const open = dialog.kind === "invite";
  const admin = useStore((s) => isAdmin(s.me));
  const owner = useStore((s) => isOwner(s.me));
  const all = useStore((s) => s.devices);
  const devices = all.filter((d) => d.manages);
  const [role, setRole] = useState<"User" | "Admin">("User");
  const [switches, setSwitches] = useState(noSwitches);
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [access, setAccess] = useState<"user" | "view">("user");
  const [end, setEnd] = useState(NO_END);
  const [formKey, setFormKey] = useState(0);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<{ url: string; pin: string } | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    setRole("User");
    setSwitches(noSwitches);
    // Opened from a device: that device. With only one there is nothing else to choose.
    const only = devices.length === 1 ? [devices[0]!.id] : [];
    setDeviceIds(dialog.payload.deviceId ? [dialog.payload.deviceId] : only);
    setAccess("user");
    setEnd(NO_END);
    setFormKey((n) => n + 1);
    setAdvanced(false);
    setInvite(null);
  }, [open]);

  const missing = deviceIds.some((id) => !devices.some((device) => device.id === id));

  const create = async () => {
    if (missing || busy) return;
    // The field says what is wrong, so show it.
    if (end.error) return setAdvanced(true);
    setBusy(true);
    const result = await actions.inviteUser({ role, deviceIds, access,
      permissions: access === "view" ? { ...switches, elevated: false, files: false, terminal: false } : switches, hours: end.minutes === null ? undefined : end.minutes / 60, delivery: "copy" });
    setBusy(false);
    if (result?.url && "pin" in result && typeof result.pin === "string") setInvite({ url: result.url, pin: result.pin });
  };

  return (
    <Dialog.Root open={open && admin} onOpenChange={(o) => { if (!o) closeDialog(); }}>
      <Dialog size="lg" className="grid max-h-[calc(100dvh-2rem)] gap-6 overflow-y-auto p-5 sm:p-8">
        {invite ? (
          <>
            <div className="grid gap-1.5">
              <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Invitation ready</Dialog.Title>
              <Dialog.Description className="text-base text-kumo-subtle">
                Send the PIN separately from the link. The link works once and expires in 10 minutes.
              </Dialog.Description>
            </div>
            <div className="grid gap-4">
              {([["Link", invite.url], ["PIN", invite.pin]] as const).map(([name, value]) => (
                <div key={name} role="group" aria-labelledby={`invite-${name}`} className="grid gap-1.5">
                  <span id={`invite-${name}`} className="text-base font-medium text-kumo-default">{name}</span>
                  <CopyableValue value={value} label={`Copy ${name === "PIN" ? name : "link"}`} />
                </div>
              ))}
            </div>
            <div className="flex justify-end">
              <Button variant="primary" onClick={closeDialog}>Done</Button>
            </div>
          </>
        ) : (
          <>
            <div className="grid gap-1.5">
              <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Invite someone</Dialog.Title>
              <Dialog.Description className="text-base text-kumo-subtle">You approve access after they sign up.</Dialog.Description>
            </div>
            <form id="invite" className="grid gap-4" noValidate onSubmit={(e) => { e.preventDefault(); void create(); }}>
              <DevicePicker devices={devices} value={deviceIds} onChange={setDeviceIds} />
              {missing && <p role="alert" className="text-base text-kumo-danger">
                A chosen device is no longer available.{" "}
                <button type="button" className="underline" onClick={() => setDeviceIds(deviceIds.filter((id) => devices.some((d) => d.id === id)))}>Remove it</button>
              </p>}
              <Select
                className="w-full min-w-0"
                label="Access"
                value={access}
                onValueChange={(v) => setAccess(v === "view" ? "view" : "user")}
                items={userAccessLabel}
              />
              <Collapsible.Root open={advanced} onOpenChange={setAdvanced}>
                <Collapsible.DefaultTrigger>Advanced</Collapsible.DefaultTrigger>
                <Collapsible.Panel keepMounted className="grid gap-4 pt-4 [&[hidden]]:hidden">
                  {owner && (
                    <Select className="w-full min-w-0" label="Role" value={role} onValueChange={(v) => setRole(v === "Admin" ? "Admin" : "User")}
                      items={{ User: "User", Admin: "Admin" }} />
                  )}
                  <fieldset className="grid gap-2 border-0 p-0">
                    <legend className="mb-1 text-base font-medium text-kumo-default">Also allow</legend>
                    {inviteSwitches.map(({ key, label, ...rest }) => (
                      <Checkbox key={key} label={tipLabel(label, access === "view" && "needsControl" in rest && "Needs Control.")} checked={switches[key] && !(access === "view" && "needsControl" in rest)}
                        disabled={access === "view" && "needsControl" in rest}
                        onCheckedChange={(checked) => setSwitches((s) => ({ ...s, [key]: checked === true }))} />
                    ))}
                  </fieldset>
                  <AccessEnd key={formKey} hourly onChange={setEnd} />
                </Collapsible.Panel>
              </Collapsible.Root>
            </form>
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={closeDialog}>Cancel</Button>
              <Button variant="primary" type="submit" form="invite" disabled={missing} loading={busy}>Create invitation</Button>
            </div>
          </>
        )}
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}
