import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Select } from "@cloudflare/kumo/components/select";
import { Text } from "@cloudflare/kumo/components/text";
import { isOwner, userAccessLabel } from "../lib/access";
import { actions, useStore } from "../lib/store";
import type { GrantPermissions, User, UserPermissionEdit } from "../lib/types";
import { AccessEnd, type EndChoice } from "./access-end";
import { DialogClose } from "./common";

type Switches = Required<GrantPermissions>;
const labels: Record<keyof Switches, string> = { clipboard: "Clipboard sync", files: "File transfers", elevated: "Elevated keys", terminal: "Terminal" };
const help: Record<keyof Switches, string | undefined> = {
  clipboard: undefined,
  files: "Needs Control.",
  elevated: "Ctrl+Alt+Del and other keys that need extra rights. Needs Control.",
  terminal: "Needs Control.",
};
const keys = Object.keys(labels) as (keyof Switches)[];
const none: Switches = { clipboard: false, files: false, elevated: false, terminal: false };
const roles = { User: "User", Admin: "Admin" } as const;
/** File transfers, elevated keys and the terminal act on the computer, so they need Control. The server refuses them for View only. */
const needsControl: (keyof Switches)[] = ["files", "elevated", "terminal"];

/** What a User has now, read from their device grants (they all carry the same access and permissions). */
function current(user: User) {
  const live = (user.grants ?? []).filter(g => g.status !== "Expired");
  const first = live[0];
  const access: "user" | "view" = first?.access === "view" ? "view" : "user";
  const permissions: Switches = { ...none, ...first?.permissions } as Switches;
  // A View only grant has none of the Control-only ones, whatever an older file still says.
  if (access === "view") for (const key of needsControl) permissions[key] = false;
  return { access, permissions, devices: live.map(g => g.deviceId) };
}

/** The permissions dialog for one person. The Users page opens it from the row's menu, so it has no button of its own. */
export function UserPermissions({ user, open, onOpenChange }: { user: User; open: boolean; onOpenChange: (open: boolean) => void }) {
  const owner = useStore(s => isOwner(s.me));
  // Only what you manage is yours to give or take.
  const all = useStore(s => s.devices);
  const devices = all.filter(d => d.manages);
  const [saving, setSaving] = useState(false);
  const [role, setRole] = useState<"Admin" | "User">(user.role === "Admin" ? "Admin" : "User");
  const [access, setAccess] = useState<"user" | "view">("user");
  const [permissions, setPermissions] = useState<Switches>(none);
  const [chosen, setChosen] = useState<string[]>([]);
  const [end, setEnd] = useState<EndChoice>({ touched: false, minutes: null, error: "" });
  const [endKey, setEndKey] = useState(0);
  const now = current(user);
  const active = (user.grants ?? []).some(g => g.status === "Active");
  const roleChanged = role !== user.role;

  // Each time it opens it starts from what the person has now.
  useEffect(() => {
    if (!open) return;
    setRole(user.role === "Admin" ? "Admin" : "User");
    setAccess(now.access);
    setPermissions(now.permissions);
    setChosen(now.devices.filter(Boolean));
    setEnd({ touched: false, minutes: null, error: "" });
    setEndKey(n => n + 1);
  }, [open]);

  function show(next: boolean) {
    if (saving) return;
    onOpenChange(next);
  }

  const view = access === "view";
  const visible = (key: keyof Switches) => key !== "elevated" && !(view && needsControl.includes(key));
  const shown = (key: keyof Switches) => (visible(key) ? permissions[key] : false);
  const sameDevices = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));
  const accessChanged = access !== now.access;
  // Moving to View only clears the Control-only ones on the server, so only what can still be set is sent.
  const changedKeys = keys.filter(key => visible(key) && shown(key) !== now.permissions[key]);
  const devicesChanged = !sameDevices(chosen, now.devices.filter(Boolean));
  const endChanged = end.touched;
  const dirty = roleChanged || endChanged || accessChanged || changedKeys.length > 0 || devicesChanged;

  async function save() {
    if (!user.accountId || !dirty) return;
    const edit: UserPermissionEdit = {};
    if (roleChanged) edit.role = role;
    if (accessChanged) edit.access = access;
    if (changedKeys.length) edit.permissions = Object.fromEntries(changedKeys.map(key => [key, shown(key)]));
    if (devicesChanged) edit.devices = chosen;
    if (endChanged) edit.expiresInMinutes = end.minutes;
    setSaving(true);
    if (await actions.saveUserPermissions(user.accountId, edit)) onOpenChange(false);
    setSaving(false);
  }

  return (
    <>
      <Dialog.Root open={open} onOpenChange={show}>
        <Dialog size="base" className="grid max-h-[90svh] gap-5 overflow-y-auto p-6">
          <div className="grid gap-1">
            <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Permissions for {user.name}</Dialog.Title>
            {user.username && <Dialog.Description className="text-base text-kumo-subtle">{user.username}</Dialog.Description>}
          </div>

          {owner && user.canChangeRole && (
            <Select label="Role" className="w-full" value={role} items={roles} disabled={saving}
              onValueChange={value => (value === "Admin" || value === "User") && setRole(value)}
              description={role === "Admin" ? "An Admin can manage the devices shared with them, including who else can use them." : undefined} />
          )}

          <fieldset className="grid gap-2 border-0 p-0">
            <legend className="mb-1 text-base font-medium">Devices</legend>
            {devices.length === 0 && <Text variant="secondary">You don't manage any devices yet.</Text>}
            {devices.map(device => (
              <Checkbox key={device.id} label={device.name} checked={chosen.includes(device.id)} disabled={saving || user.owns?.some(d => d.id === device.id)}
                onCheckedChange={checked => setChosen(list => checked === true ? [...list, device.id] : list.filter(id => id !== device.id))} />
            ))}
          </fieldset>

          {chosen.length > 0 && <>
            <Select label="Access on these devices" className="w-full" value={access} items={userAccessLabel} disabled={saving}
              onValueChange={value => (value === "user" || value === "view") && setAccess(value)} />
            <fieldset className="grid gap-3 border-0 p-0">
              <legend className="mb-1 text-base font-medium">Also allow</legend>
              {keys.filter(visible).map(key => (
                <div key={key} className="grid gap-0.5">
                  <Checkbox label={labels[key]} checked={shown(key)} data-testid={"permission-" + key} disabled={saving}
                    onCheckedChange={checked => setPermissions(next => ({ ...next, [key]: checked === true }))} />
                  {help[key] && <span className="pl-6 text-sm text-kumo-subtle">{help[key]}</span>}
                </div>
              ))}
            </fieldset>
          </>}

          {active ? (
            <AccessEnd key={endKey} expiresAt={user.expiresAt} disabled={saving} onChange={setEnd} />
          ) : (
            <Text variant="secondary">Approve this person before setting when their access ends.</Text>
          )}

          <div className="flex justify-end gap-2">
            <Button disabled={saving} onClick={() => show(false)}>Cancel</Button>
            <Button variant="primary" loading={saving} disabled={saving || !dirty || !!end.error} onClick={() => void save()}>
              Save permissions
            </Button>
          </div>
          <DialogClose disabled={saving} />
        </Dialog>
      </Dialog.Root>
    </>
  );
}
