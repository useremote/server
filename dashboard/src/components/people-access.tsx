// "People with access" on the device page: the owner and everyone it was shared with, for people who manage it.
// Change, add and remove access here; the owner can also hand the device to someone else.
import { useLayoutEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Select } from "@cloudflare/kumo/components/select";
import { Text } from "@cloudflare/kumo/components/text";
import { PlusIcon } from "@phosphor-icons/react";
import { accessAtMost, accessLabel, accessModes } from "../lib/access";
import { actions, openDialog, useStore } from "../lib/store";
import type { Device, GrantPermissions, Person } from "../lib/types";
import { AccessEnd, type EndChoice } from "./access-end";
import { Card, ConfirmDialog, DialogClose, LocalTimestamp, Row } from "./common";

const SWITCHES = [
  { key: "clipboard", label: "Clipboard sync", needsControl: false },
  { key: "files", label: "File transfers", needsControl: true },
  { key: "terminal", label: "Terminal", needsControl: true },
] as const;

const endText = (expires: string) => Number.isFinite(Date.parse(expires)) ? <>Access ends <LocalTimestamp timestamp={expires} /></> : <>Access ends {expires}</>;

export function PeopleWithAccess({ device }: { device: Device }) {
  const [editing, setEditing] = useState<Person>();
  const [removing, setRemoving] = useState<Person>();
  const [transfer, setTransfer] = useState(false);
  const me = useStore(s => s.me);
  const people = device.people?.filter(p => p.accountId !== device.owner?.id) ?? [];
  return (
    <section className="grid min-w-0 content-start gap-2.5" aria-labelledby="people-access">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Text as="h2" variant="heading"><span id="people-access">People with access</span></Text>
        <Button icon={<PlusIcon />} onClick={() => openDialog("share", { deviceId: device.id })}>Share with...</Button>
      </div>
      <Card>
        {device.owner && (
          <Row className="flex-wrap justify-between gap-3">
            <div className="grid min-w-0">
              <span className="text-base font-medium text-kumo-default [overflow-wrap:anywhere]">{device.owns ? "You" : device.owner.name}</span>
              <span className="text-base text-kumo-subtle">Owner of this device</span>
            </div>
            {device.owns && <Button onClick={() => setTransfer(true)}>Transfer</Button>}
          </Row>
        )}
        {people.map(p => {
          const mine = p.accountId === me?.id;
          return (
            <Row key={p.accountId} className="flex-wrap justify-between gap-3">
              <div className="grid min-w-0 justify-items-start">
                <span className="text-base font-medium text-kumo-default [overflow-wrap:anywhere]">{mine ? `${p.name} (you)` : p.name}</span>
                <span className="text-base text-kumo-subtle">{accessLabel[p.access]}</span>
                {p.expires && <span className="text-base text-kumo-subtle">{endText(p.expires)}</span>}
                {p.status !== "Active" && <Badge variant={p.status === "Expired" ? "neutral" : "warning"}>{p.status === "Awaiting approval" ? "Waiting for approval" : p.status}</Badge>}
              </div>
              {!mine && (
                <div className="flex gap-2">
                  <Button aria-label={`Change ${p.name}'s access`} onClick={() => setEditing(p)}>Change</Button>
                  <Button variant="secondary-destructive" aria-label={`Remove ${p.name}'s access`} onClick={() => setRemoving(p)}>Remove access</Button>
                </div>
              )}
            </Row>
          );
        })}
        {!people.length && <Row><span className="text-base text-kumo-subtle">Not shared with anyone else.</span></Row>}
      </Card>
      <PersonDialog device={device} person={editing} onClose={() => setEditing(undefined)} />
      <ConfirmDialog open={!!removing} onOpenChange={open => !open && setRemoving(undefined)}
        title={`Remove ${removing?.name ?? "their"}${removing ? "'s" : ""} access?`}
        description={`They can't connect to ${device.name} any more. Their account stays.`}
        confirm="Remove access"
        onConfirm={() => removing && actions.removeDevicePerson(device.id, removing.accountId)} />
      <TransferDialog device={device} open={transfer} onClose={() => setTransfer(false)} />
    </section>
  );
}

function PersonDialog({ device, person, onClose }: { device: Device; person?: Person; onClose: () => void }) {
  // Kept while the dialog closes, so its content doesn't vanish mid-animation.
  const [shown, setShown] = useState(person);
  const [access, setAccess] = useState<Person["access"]>("user");
  const [switches, setSwitches] = useState<GrantPermissions>({});
  const [end, setEnd] = useState<EndChoice>();
  const [saving, setSaving] = useState(false);
  useLayoutEffect(() => {
    if (!person) return;
    setShown(person);
    setAccess(person.access);
    setSwitches(person.permissions ?? {});
    setEnd(undefined);
  }, [person]);
  // Nobody shares more than they hold, and Administrative is only for Admins and the Owner.
  const levels = accessModes.filter(a => accessAtMost(a, device.accountAccess ?? device.access) && (a !== "full" || shown?.role !== "User")).reverse();
  const allowed = (key: (typeof SWITCHES)[number]["key"]) => device.owns || (key === "terminal" ? device.terminal === true : device.permissions?.[key] === true);
  async function save() {
    if (!shown || saving || end?.error) return;
    setSaving(true);
    const permissions = Object.fromEntries(SWITCHES.map(s => [s.key, allowed(s.key) && !(s.needsControl && access === "view") && switches[s.key] === true]));
    const ok = await actions.setDevicePerson(device.id, shown.accountId,
      { access, permissions, ...(end?.touched ? { expiresInMinutes: end.minutes } : {}) });
    setSaving(false);
    if (ok) onClose();
  }
  return (
    <Dialog.Root open={!!person} onOpenChange={open => !open && !saving && onClose()}>
      <Dialog size="base" className="grid max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{shown?.name}'s access</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">What {shown?.name} can do on {device.name}.</Dialog.Description>
        </div>
        <Select label="Access" className="w-full" value={access} disabled={saving}
          items={Object.fromEntries(levels.map(a => [a, accessLabel[a]]))}
          description={access === "view" ? "They see the screen but can't use the mouse or keyboard." : access === "full" ? "They can also work in administrator windows." : "They can use the mouse and keyboard."}
          onValueChange={value => (value === "view" || value === "user" || value === "full") && setAccess(value)} />
        <fieldset className="grid gap-2 border-0 p-0">
          <legend className="mb-1 text-base font-medium text-kumo-default">Also allow</legend>
          {SWITCHES.map(s => {
            const reason = !allowed(s.key) ? "Your access does not include this." : s.needsControl && access === "view" ? "Requires Control." : "";
            return <div key={s.key} className="grid gap-0.5">
              <Checkbox label={s.label} checked={!reason && switches[s.key] === true} disabled={!!reason || saving}
                onCheckedChange={checked => setSwitches(v => ({ ...v, [s.key]: checked === true }))} />
              {reason && <span className="pl-6 text-base text-kumo-subtle">{reason}</span>}
            </div>;
          })}
        </fieldset>
        {shown && <AccessEnd key={shown.accountId + String(!!person)} expiresAt={shown.expires && Number.isFinite(Date.parse(shown.expires)) ? shown.expires : null} disabled={saving} onChange={setEnd} />}
        <div className="flex justify-end gap-2">
          <Button disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!!end?.error} onClick={() => void save()}>Save</Button>
        </div>
        <DialogClose disabled={saving} />
      </Dialog>
    </Dialog.Root>
  );
}

function TransferDialog({ device, open, onClose }: { device: Device; open: boolean; onClose: () => void }) {
  const users = useStore(s => s.users);
  const [id, setId] = useState("");
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    setId("");
    setKeep(true);
  }, [open]);
  const candidates = users.filter(u => u.accountId && !u.you && u.role !== "User" && !u.pendingApproval && u.status !== "Expired");
  const chosen = candidates.find(u => u.accountId === id);
  async function confirm() {
    if (!chosen?.accountId || busy) return;
    setBusy(true);
    if (await actions.transferDevice(device.id, chosen.accountId, keep)) onClose();
    setBusy(false);
  }
  return (
    <Dialog.Root open={open} onOpenChange={next => !next && !busy && onClose()}>
      <Dialog size="base" className="grid max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Transfer {device.name}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">
            The new owner decides who can use this device. You confirm it's you first.
          </Dialog.Description>
        </div>
        {candidates.length === 0 ? <Text variant="secondary">Only the server Owner or an Admin can receive a device, and there is nobody else.</Text> : (
          <>
            <Select label="New owner" className="w-full" value={id} disabled={busy}
              items={[{ value: "", label: "Choose a person" }, ...candidates.map(u => ({ value: u.accountId!, label: u.name }))]}
              onValueChange={value => setId(value ?? "")} />
            <Checkbox label="Keep my own access" checked={keep} disabled={busy} onCheckedChange={checked => setKeep(checked === true)} />
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          {candidates.length > 0 && <Button variant="destructive" loading={busy} disabled={!chosen} onClick={() => void confirm()}>Transfer</Button>}
        </div>
        <DialogClose disabled={busy} />
      </Dialog>
    </Dialog.Root>
  );
}
