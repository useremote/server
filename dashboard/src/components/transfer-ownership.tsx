import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Text } from "@cloudflare/kumo/components/text";
import { CrownIcon } from "@phosphor-icons/react";
import { actions, useStore } from "../lib/store";
import { DialogClose } from "./common";

/**
 * Hands the server to another account. Only the Owner sees this. The new Owner must already be approved, have a way to
 * sign in and no end date; the old Owner becomes an Admin. The server asks the Owner to confirm it's them first.
 */
export function TransferOwnership() {
  const users = useStore(s => s.users);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState("");
  const [typed, setTyped] = useState("");
  const candidates = users.filter(u => !u.primaryOwner && !u.you && u.username && u.status === "Active" && !u.expiresAt && u.methods && u.methods !== "None");
  const items = Object.fromEntries(candidates.map(u => [u.username!, `${u.name} (${u.username})`]));
  const chosen = candidates.find(u => u.username === target);

  function show(next: boolean) {
    if (busy) return;
    if (next) { setTarget(""); setTyped(""); }
    setOpen(next);
  }

  async function confirm() {
    if (!chosen?.username || !chosen.accountId || typed.trim().toLowerCase() !== chosen.username) return;
    setBusy(true);
    if (await actions.transferOwnership(chosen.accountId, chosen.username)) setOpen(false);
    setBusy(false);
  }

  return (
    <>
      <Button variant="destructive" icon={<CrownIcon />} onClick={() => show(true)}>Transfer ownership</Button>
      <Dialog.Root open={open} onOpenChange={show}>
        <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-5 p-6">
          <div className="grid gap-1.5">
            <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Transfer ownership</Dialog.Title>
            <Dialog.Description className="text-base text-kumo-subtle">
              The new Owner takes over this Remote, its settings and its sign-in methods. You become an Admin and keep your own devices. You confirm with your passkey or authenticator code first.
            </Dialog.Description>
          </div>
          {candidates.length === 0 ? (
            <Text variant="secondary">Nobody can take over yet. The new Owner needs an approved account with a way to sign in and no end date for their access.</Text>
          ) : (
            <>
              <Select className="w-full" label="New Owner" placeholder="Choose an account" items={items} value={target} disabled={busy}
                onValueChange={value => typeof value === "string" && setTarget(value)} />
              {chosen && (
                <Input label={`Type ${chosen.username} to confirm`} autoComplete="off" autoCapitalize="none" spellCheck={false} value={typed}
                  onChange={e => setTyped(e.currentTarget.value)} />
              )}
            </>
          )}
          <div className="flex justify-end gap-2">
            <Button disabled={busy} onClick={() => show(false)}>Cancel</Button>
            <Button variant="destructive" loading={busy} disabled={busy || !chosen || typed.trim().toLowerCase() !== chosen.username} onClick={() => void confirm()}>
              Transfer ownership
            </Button>
          </div>
          <DialogClose disabled={busy} />
        </Dialog>
      </Dialog.Root>
    </>
  );
}
