// Invite someone: which devices they get and whether they can control them. Role, extra permissions and an end time
// wait under Advanced. Only devices you manage can be shared, and choosing none makes an account with no access yet.
import { useLayoutEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { InputGroup } from "@cloudflare/kumo/components/input-group";
import { Select } from "@cloudflare/kumo/components/select";
import { CaretDownIcon, CheckIcon, LinkIcon } from "@phosphor-icons/react";
import { isAdmin, isOwner, userAccessLabel } from "../lib/access";
import type { Device } from "../lib/types";
import { actions, closeDialog, toasts, useStore } from "../lib/store";
import { CopyableValue, copyText, DialogClose } from "./common";

const MAX_HOURS = 8760;

/** What a new User can be given besides viewing or controlling. All off until chosen. */
const inviteSwitches = [
  { key: "clipboard", label: "Clipboard sync" },
  { key: "files", label: "File transfers" },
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
  const [hours, setHours] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<{ url: string; pin: string } | null>(null);
  const [copied, setCopied] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    setRole("User");
    setSwitches(noSwitches);
    // Opened from a device: that device. With only one there is nothing else to choose.
    const only = devices.length === 1 ? [devices[0]!.id] : [];
    setDeviceIds(dialog.payload.deviceId ? [dialog.payload.deviceId] : only);
    setAccess("user");
    setHours("");
    setAdvanced(false);
    setInvite(null);
    setCopied(false);
  }, [open]);

  const trimmed = hours.trim();
  const hoursValue = trimmed === "" ? undefined : Number(trimmed);
  const hoursBad = hoursValue !== undefined && (!Number.isInteger(hoursValue) || hoursValue < 1 || hoursValue > MAX_HOURS);
  const missing = deviceIds.some((id) => !devices.some((device) => device.id === id));
  const ready = !missing && !hoursBad;
  // Said beside the button, so nobody has to guess why it is off.
  const why = missing ? "A chosen device is no longer available."
    : hoursBad ? "Fix the access duration under Advanced." : "";

  const create = async () => {
    if (!ready || busy) return;
    setBusy(true);
    const result = await actions.inviteUser({ role, deviceIds, access,
      permissions: access === "view" ? { ...switches, elevated: false, terminal: false } : switches, hours: hoursValue, delivery: "copy" });
    setBusy(false);
    if (result?.url && "pin" in result && typeof result.pin === "string") setInvite({ url: result.url, pin: result.pin });
  };

  return (
    <Dialog.Root open={open && admin} onOpenChange={(o) => { if (!o) closeDialog(); }}>
      <Dialog size="lg" className="grid max-h-[calc(100dvh-2rem)] gap-6 overflow-y-auto p-6 sm:p-8">
        {invite ? (
          <>
            <div className="grid gap-1.5">
              <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Invitation ready</Dialog.Title>
              <Dialog.Description className="text-base text-kumo-subtle">
                Send the link and the PIN separately. The link works once and expires in 10 minutes. You approve them after they sign up.
              </Dialog.Description>
            </div>
            <div className="grid gap-1.5">
              <span className="text-base font-medium text-kumo-default">PIN</span>
              <CopyableValue value={invite.pin} label="Copy PIN" />
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              <Input aria-label="Invite link" value={invite.url} readOnly className="min-w-0 flex-1 basis-full sm:basis-auto" onFocus={(e) => e.currentTarget.select()} />
              <Button
                icon={copied ? <CheckIcon /> : <LinkIcon />}
                onClick={() => {
                  void copyText(invite.url).then(ok => ok ? setCopied(true)
                    : toasts.add({ title: "Select the link and copy it yourself", timeout: 8000 }));
                }}
              >
                {copied ? "Copied" : "Copy link"}
              </Button>
            </div>
            <div className="flex justify-end">
              <Button variant="primary" onClick={closeDialog}>Done</Button>
            </div>
          </>
        ) : (
          <>
            <div className="grid gap-1.5">
              <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Invite someone</Dialog.Title>
              <Dialog.Description className="text-base text-kumo-subtle">They get a link to create an account. You approve them before they can connect.</Dialog.Description>
            </div>
            <form id="invite" className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
              <DevicePicker devices={devices} value={deviceIds} onChange={setDeviceIds} />
              {missing && <p role="alert" className="text-sm text-kumo-danger">
                A chosen device is no longer available.{" "}
                <button type="button" className="underline" onClick={() => setDeviceIds(deviceIds.filter((id) => devices.some((d) => d.id === id)))}>Remove it</button>
              </p>}
              <Select
                className="w-full min-w-0"
                label="Access"
                description={access === "view" ? "They see the screen but can't use the mouse or keyboard." : "They can use the mouse and keyboard."}
                value={access}
                onValueChange={(v) => setAccess(v === "view" ? "view" : "user")}
                items={userAccessLabel}
              />
              <Collapsible.Root open={advanced} onOpenChange={setAdvanced}>
                <Collapsible.DefaultTrigger>Advanced</Collapsible.DefaultTrigger>
                <Collapsible.Panel className="grid gap-4 pt-4">
                  {owner && (
                    <Select className="w-full min-w-0" label="Role" value={role} onValueChange={(v) => setRole(v === "Admin" ? "Admin" : "User")}
                      items={{ User: "User", Admin: "Admin" }} />
                  )}
                  <fieldset className="grid gap-2 border-0 p-0">
                    <legend className="mb-1 text-base font-medium text-kumo-default">Extra permissions</legend>
                    {inviteSwitches.map(({ key, label, ...rest }) => (
                      <Checkbox key={key} label={label} checked={switches[key] && !(access === "view" && "needsControl" in rest)}
                        disabled={access === "view" && "needsControl" in rest}
                        onCheckedChange={(checked) => setSwitches((s) => ({ ...s, [key]: checked === true }))} />
                    ))}
                  </fieldset>
                  <InputGroup label="Access duration" error={hoursBad ? { message: `1 to ${MAX_HOURS} hours.`, match: true } : undefined}>
                    <InputGroup.Input inputMode="numeric" pattern="[0-9]*" autoComplete="off" placeholder="No expiration" value={hours}
                      onChange={(e) => setHours(e.currentTarget.value)} />
                    <InputGroup.Addon align="end">hours</InputGroup.Addon>
                  </InputGroup>
                  <p className="text-sm text-kumo-subtle">Each invitation gets its own PIN, shown after you create it.</p>
                </Collapsible.Panel>
              </Collapsible.Root>
            </form>
            <div className="grid gap-3 sm:flex sm:items-center sm:justify-end">
              {why && <p id="invite-why" className="text-sm text-kumo-subtle sm:mr-auto">{why}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button onClick={closeDialog}>Cancel</Button>
                <Button variant="primary" type="submit" form="invite" disabled={!ready} loading={busy} aria-describedby={why ? "invite-why" : undefined}>
                  Create invitation
                </Button>
              </div>
            </div>
          </>
        )}
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}
