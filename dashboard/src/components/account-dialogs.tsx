import { useLayoutEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Text } from "@cloudflare/kumo/components/text";
import { CopyableValue, DialogClose, req } from "./common";

/** What a username can be. The server checks again, and also that nobody else has it or reserved it. */
export const USERNAME_HELP = "Use 3 to 32 letters, digits, dots, hyphens or underscores, starting with a letter or digit.";
export const validUsername = (value: string) => /^[a-z0-9][a-z0-9._-]{2,31}$/.test(value.trim().toLowerCase());

/** The username of a new account. The rule shows once what was typed breaks it. */
export function NewUsername({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [left, setLeft] = useState(false);
  return (
    <Input label={req("Username")} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} value={value} required
      pattern={"\\s*[A-Za-z0-9][A-Za-z0-9._\\-]{2,31}\\s*"} title={USERNAME_HELP}
      error={left && value.trim() && !validUsername(value) ? USERNAME_HELP : undefined}
      onBlur={() => setLeft(true)} onChange={e => onChange(e.currentTarget.value)} />
  );
}

/** Gives an account a new username. `onSave` resolves true when it worked. The old name stays on the account and is held back for 30 days. */
export function UsernameDialog({ open, onOpenChange, current, who, onSave }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: string;
  /** "your" for your own account, or a name for someone else's. */
  who?: string;
  onSave: (username: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => { if (open) setValue(current); }, [open, current]);
  const next = value.trim().toLowerCase();
  const problem = next && next !== current && !validUsername(next) ? USERNAME_HELP : "";
  function show(open: boolean) {
    if (busy) return;
    onOpenChange(open);
  }
  async function save() {
    if (!next || next === current || problem) return;
    setBusy(true);
    const saved = await onSave(next);
    setBusy(false);
    if (saved) onOpenChange(false);
  }
  return (
    <Dialog.Root open={open} onOpenChange={show}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 sm:p-8">
        <form className="grid gap-6" onSubmit={e => { e.preventDefault(); void save(); }}>
          <div className="grid gap-1.5">
            <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Change {who ? `${who}'s` : "your"} username</Dialog.Title>
            <Dialog.Description className="text-base text-kumo-subtle">
              {who ? "They" : "You"} sign in with the new username. The old one stays reserved for 30 days.
            </Dialog.Description>
          </div>
          <Input label="New username" autoComplete="off" autoCapitalize="none" spellCheck={false} value={value} maxLength={32}
            error={problem && value ? problem : undefined} onChange={e => setValue(e.currentTarget.value)} autoFocus />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" disabled={busy} onClick={() => show(false)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={busy || !next || next === current || !!problem}>Change username</Button>
          </div>
        </form>
        <DialogClose disabled={busy} />
      </Dialog>
    </Dialog.Root>
  );
}

/**
 * Deletes an account. Its username is typed only when something goes with it (devices are unpaired) or it is your own.
 * The confirmation with a passkey or authenticator code comes from the server.
 */
export function DeleteAccountDialog({ open, onOpenChange, username, name, own, devices = [], onDelete }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  username: string;
  name: string;
  own?: boolean;
  /** Names of the devices the account owns, which are unpaired with it. */
  devices?: string[];
  onDelete: (typed: string) => Promise<boolean>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => { if (open) setTyped(""); }, [open, username]);
  const confirm = !!own || devices.length > 0;
  const matches = !confirm || typed.trim().toLowerCase() === username.toLowerCase();
  function show(open: boolean) {
    if (busy) return;
    onOpenChange(open);
  }
  async function remove() {
    if (!matches) return;
    setBusy(true);
    const done = await onDelete(confirm ? typed.trim() : username);
    setBusy(false);
    if (done) onOpenChange(false);
  }
  return (
    <Dialog.Root open={open} onOpenChange={show}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-5 p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{own ? "Delete your account?" : `Delete ${name}'s account?`}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">
            {own ? "You lose" : "They lose"} access to every device right away. This can't be undone.
          </Dialog.Description>
        </div>
        {devices.length > 0 && (
          <div className="grid gap-1">
            <Text>{devices.length === 1 ? "This device is removed too and has to be paired again:" : "These devices are removed too and have to be paired again:"}</Text>
            <ul className="grid list-disc pl-5 text-base">{devices.map((d, i) => <li key={i} className="[overflow-wrap:anywhere]">{d}</li>)}</ul>
          </div>
        )}
        {confirm && <>
          <CopyableValue value={username} label="Copy username" />
          <Input label="Type the username to confirm" autoComplete="off" autoCapitalize="none" spellCheck={false} value={typed} disabled={busy}
            onChange={e => setTyped(e.currentTarget.value)} />
          {!matches && typed.length > 0 && <Text variant="secondary">Type the username exactly as shown.</Text>}
        </>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={() => show(false)}>Cancel</Button>
          <Button variant="destructive" loading={busy} disabled={busy || !matches} onClick={() => void remove()}>
            Delete account
          </Button>
        </div>
        <DialogClose disabled={busy} />
      </Dialog>
    </Dialog.Root>
  );
}
