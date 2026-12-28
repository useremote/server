// Share a device: give someone who already has an account access to it, or invite someone new. Opened from the
// device page, the Devices page and right after pairing (openDialog("share", { deviceId })).
import { useLayoutEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Select } from "@cloudflare/kumo/components/select";
import { isAdmin, userAccessLabel } from "../lib/access";
import { actions, closeDialog, openDialog, useStore } from "../lib/store";
import type { Device, User } from "../lib/types";
import { DialogClose } from "./common";

/** Accounts that can be given this device: approved, not yourself, and without access or ownership already. */
export function shareCandidates(users: User[], device: Device) {
  return users.filter(user => user.accountId && !user.you && !user.pendingApproval && user.status !== "Expired" && user.accountId !== device.owner?.id &&
    !device.people?.some(person => person.accountId === user.accountId) && !user.grants?.some(grant => grant.deviceId === device.id));
}

export function ShareDialog() {
  const dialog = useStore(s => s.dialog);
  const open = dialog.kind === "share";
  const device = useStore(s => s.devices.find(d => d.id === dialog.payload.deviceId));
  const users = useStore(s => s.users);
  const admin = useStore(s => isAdmin(s.me));
  const [id, setId] = useState("");
  const [access, setAccess] = useState<"user" | "view">("user");
  const [saving, setSaving] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    setId("");
    setAccess("user");
  }, [open]);
  const people = device ? shareCandidates(users, device) : [];
  const person = people.find(user => user.accountId === id);
  // Nobody shares more than they hold.
  const viewOnly = (device?.accountAccess ?? device?.access) === "view";
  async function share() {
    if (!person?.accountId || !device || saving) return;
    setSaving(true);
    if (await actions.setDevicePerson(device.id, person.accountId, { access: viewOnly ? "view" : access, permissions: {} })) closeDialog();
    setSaving(false);
  }
  return (
    <Dialog.Root open={open && !!device} onOpenChange={next => !next && !saving && closeDialog()}>
      <Dialog size="base" className="grid max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Share {device?.name}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">
            {people.length ? "Give someone with an account access, or invite someone new." : admin ? "Invite someone to give them access to this device." : "Ask an Admin to invite the person you want to share it with."}
          </Dialog.Description>
        </div>
        {people.length > 0 && <Select label="Person" className="w-full" value={id} disabled={saving}
          items={[{ value: "", label: "Choose a person" }, ...people.map(user => ({ value: user.accountId!, label: user.name }))]}
          onValueChange={value => setId(value ?? "")} />}
        {people.length > 0 && <Select label="Access" className="w-full" value={viewOnly ? "view" : access} disabled={saving || viewOnly}
          description={viewOnly ? "You can share View only access to this device." : access === "view"
            ? "They see the screen but can't use the mouse or keyboard." : "They can use the mouse and keyboard."}
          items={userAccessLabel} onValueChange={value => setAccess(value === "view" ? "view" : "user")} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={saving} onClick={closeDialog}>Cancel</Button>
          {admin && <Button disabled={saving} variant={people.length ? "secondary" : "primary"} onClick={() => openDialog("invite", { deviceId: device!.id })}>Invite someone</Button>}
          {people.length > 0 && <Button variant="primary" disabled={!person} loading={saving} onClick={() => void share()}>Share</Button>}
        </div>
        <DialogClose disabled={saving} />
      </Dialog>
    </Dialog.Root>
  );
}
