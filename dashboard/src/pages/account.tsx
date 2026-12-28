import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { DesktopIcon, DeviceMobileIcon, DotsThreeIcon, KeyIcon, PasswordIcon, PencilSimpleIcon, PlusIcon, ShieldCheckIcon, TrashIcon, UsbIcon, UserIcon, VaultIcon } from "@phosphor-icons/react";
import { actions, failed, getState, setState, toasts, useStore } from "../lib/store";
import { call } from "../lib/remote-backend";
import type { Passkey } from "../lib/types";
import { Card, ConfirmDialog, DialogClose, LocalTimestamp, Meta, Row, SectionHeading, req } from "../components/common";
import { BrowserSessions } from "../components/browser-sessions";
import { RoleBadge } from "../components/role-badge";
import { AccessCountdown } from "../components/access-countdown";
import { passkeysUsable } from "../lib/passkeys";
import { DeleteAccountDialog, UsernameDialog } from "../components/account-dialogs";


function Method({ icon, name, detail, status, action }: { icon: ReactNode; name: string; detail: ReactNode; status?: ReactNode; action: ReactNode }) {
  return (
    <Row className="flex-wrap py-3">
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-kumo-tint text-kumo-default [&>svg]:size-4">
        {icon}
      </span>
      <div className="grid min-w-48 flex-1 gap-0.5">
        <span className="flex items-center gap-2 text-base font-medium text-kumo-default">
          {name}
          {status}
        </span>
        <span className="text-sm text-kumo-subtle">{detail}</span>
      </div>
      {action}
    </Row>
  );
}

const on = (label = "On") => (
  <Badge variant="success" appearance="dot">
    {label}
  </Badge>
);

function MethodDialog({ open, onOpenChange, children }: { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-8">
        {children}
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}

/** The layout every method dialog shares, as in Figma: title, description, fields, then Cancel and the main action. */
function DialogForm({
  title,
  description,
  submit,
  busy,
  onSubmit,
  onCancel,
  extra,
  children,
}: {
  title: string;
  description?: ReactNode;
  submit: string;
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  /** A secondary action on the left, such as Turn off. */
  extra?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <form
      className="grid gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) onSubmit();
      }}
    >
      <div className="grid gap-1.5">
        <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{title}</Dialog.Title>
        {description && <Dialog.Description className="text-base text-kumo-subtle">{description}</Dialog.Description>}
      </div>
      {children && <div className="grid gap-4">{children}</div>}
      <div className="flex flex-wrap items-center gap-2">
        {extra}
        <span className="flex-1" />
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={busy}>
          {submit}
        </Button>
      </div>
    </form>
  );
}

// ---------- the dialogs from Figma ----------
// Each form mounts when its dialog opens, so it always starts empty.

function PasswordForm({ hasPassword, onDone }: { hasPassword: boolean; onDone: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <DialogForm
      title={hasPassword ? "Change password" : "Set a password"}
      description={hasPassword ? "Use at least 12 characters. Passkeys stay as they are." : "Use at least 12 characters. You'll sign in with your username and this password."}
      submit={hasPassword ? "Update password" : "Set password"}
      busy={busy}
      onCancel={onDone}
      onSubmit={async () => {
        if (next !== again) return setMismatch(true);
        setBusy(true);
        const ok = await actions.changePassword(hasPassword ? current : "", next);
        setBusy(false);
        if (ok) onDone();
      }}
    >
      {hasPassword && <Input label={req("Current password")} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.currentTarget.value)} required autoFocus />}
      <Input
        label={req("New password")}
        type="password"
        autoComplete="new-password"
        placeholder="At least 12 characters"
        value={next}
        onChange={(e) => setNext(e.currentTarget.value)}
        minLength={12}
        required
        autoFocus={!hasPassword}
      />
      <Input
        label={req("Confirm new password")}
        type="password"
        autoComplete="new-password"
        placeholder="Repeat the new password"
        value={again}
        onChange={(e) => { setAgain(e.currentTarget.value); setMismatch(false); }}
        error={mismatch ? "The new passwords don't match." : undefined}
        minLength={12}
        required
      />
    </DialogForm>
  );
}

function CredentialForm({ kind, onDone }: { kind: "passkey" | "key"; onDone: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const key = kind === "key";
  return (
    <DialogForm
      title={key ? "Add a security key" : "Add a passkey"}
      description={key ? "Insert the key, select Continue, then touch the key when it flashes." : "Your browser asks you to confirm with this device's screen lock, or with your phone."}
      submit="Continue"
      busy={busy}
      onCancel={onDone}
      onSubmit={async () => {
        setBusy(true);
        const ok = await actions.addPasskey(name.trim(), kind);
        setBusy(false);
        if (ok) onDone();
      }}
    >
      <Input
        label={key ? "Key name" : "Passkey name"}
        placeholder={key ? "YubiKey 5C" : "Work laptop"}
        value={name}
        onChange={(e) => setName(e.currentTarget.value)}
        maxLength={64}
        autoFocus
      />
    </DialogForm>
  );
}

function AuthenticatorForm({ onDone }: { onDone: () => void }) {
  const [setup, setSetup] = useState<{ qr: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    actions.startAuthenticator().then((s) => {
      if (!live) return;
      if (s) setSetup(s);
      else onDone();
    });
    return () => {
      live = false;
    };
  }, []);
  return (
    <DialogForm
      title="Set up an authenticator app"
      description="Scan the code with your app, then enter the six-digit code it shows."
      submit="Verify"
      busy={busy}
      onCancel={onDone}
      onSubmit={async () => {
        setBusy(true);
        const ok = await actions.confirmAuthenticator(code);
        setBusy(false);
        if (ok) onDone();
      }}
    >
      <div className="flex flex-wrap items-center gap-5">
        <div className="flex size-32 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white p-1.5">
          {setup ? <img src={setup.qr} alt="QR code for your authenticator app" className="size-full" /> : <span className="text-sm text-black/60">Loading</span>}
        </div>
        <div className="grid min-w-0 flex-1 gap-1">
          <span className="text-base font-medium text-kumo-default">Can't scan it?</span>
          <span className="text-sm text-kumo-subtle">Enter this key in your app:</span>
          <code className="text-sm break-words text-kumo-default">{setup?.secret ?? ""}</code>
        </div>
      </div>
      <Input
        label={req("Six-digit code")}
        placeholder="000 000"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]{6,7}"
        maxLength={7}
        value={code}
        onChange={(e) => setCode(e.currentTarget.value)}
        required
        autoFocus
      />
    </DialogForm>
  );
}

// ---------- profile ----------

/** Mounts each time the dialog opens, so it always starts from the saved profile. */
function ProfileForm({ onDone }: { onDone: () => void }) {
  const me = useStore((s) => s.me);
  const [name, setName] = useState(me?.name ?? "");
  const [busy, setBusy] = useState(false);
  return (
    <DialogForm
      title="Edit profile"
      submit="Save"
      busy={busy}
      onCancel={onDone}
      onSubmit={async () => {
        setBusy(true);
        const saved = await actions.updateProfile(name.trim());
        setBusy(false);
        if (saved) onDone();
      }}
    >
      <Input label={req("Name")} autoComplete="name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} required autoFocus />
      <Input label="Username" value={me?.username ?? ""} readOnly disabled />
    </DialogForm>
  );
}

function ProfileSection({ onEdit, onUsername }: { onEdit: () => void; onUsername: () => void }) {
  const me = useStore((s) => s.me);
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <SectionHeading title="Profile" />
      <Card>
        <Method
          icon={<UserIcon />}
          name={me?.name ?? ""}
          detail={me?.username ?? ""}
          status={me && <><RoleBadge role={me.role} /><AccessCountdown expiresAt={me.expiresAt} /></>}
          action={<span className="flex flex-wrap gap-2"><Button onClick={onUsername}>Change username</Button><Button icon={<PencilSimpleIcon />} onClick={onEdit}>Edit profile</Button></span>}
        />
      </Card>
    </section>
  );
}

// ---------- members ----------

type MemberAccount = { name: string; username: string; password: { changedAt: string } | null };

function MemberProfileForm({ account, onSaved, onDone }: { account: MemberAccount; onSaved: (a: MemberAccount) => void; onDone: () => void }) {
  const [name, setName] = useState(account.name);
  const [busy, setBusy] = useState(false);
  return (
    <DialogForm
      title="Edit profile"
      submit="Save"
      busy={busy}
      onCancel={onDone}
      onSubmit={async () => {
        setBusy(true);
        try {
          onSaved(await call<MemberAccount>("PATCH", "/api/member/profile", { name: name.trim() }));
          toasts.add({ title: "Profile saved", timeout: 5000 });
          onDone();
        } catch (e) {
          failed("Couldn't save your profile", e);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Input label={req("Name")} autoComplete="name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} required autoFocus />
    </DialogForm>
  );
}

const initialsOf = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

// ---------- page ----------

type Open = "profile" | "password" | "passkey" | "key" | "totp" | null;

/** Your own account: profile, sign-in methods, signed-in browsers and deletion. A tab of Settings. */
export function AccountSettings() {
  const me = useStore(s => s.me);
  const primaryOwner = me?.primaryOwner === true;
  const [member, setMember] = useState<MemberAccount | null>(null);
  useEffect(() => {
    if (!primaryOwner) void call<MemberAccount>("GET", "/api/member/account").then(setMember, e => failed("Couldn't load your account", e));
  }, [primaryOwner, me?.id, me?.username]);
  const all = useStore((s) => s.passkeys);
  const settings = useStore((s) => s.authSettings);
  const methods = useStore((s) => s.signInMethods);
  const usable = passkeysUsable(methods);
  const [open, setOpen] = useState<Open>(null);
  const [shown, setShown] = useState<Open>(null); // keeps the closing dialog's content while it animates out
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [totpOffOpen, setTotpOffOpen] = useState(false);
  const [usernameOpen, setUsernameOpen] = useState(false);
  const [deleteAccountOpen, setDeleteAccountOpen] = useState(false);
  const devices = useStore(s => s.devices);
  const ownDevices = devices.filter(d => d.owns).map(d => d.name);
  const [draft, setDraft] = useState("");
  const passkeys = all.filter((p) => p.kind !== "key");
  const keys = all.filter((p) => p.kind === "key");
  const show = (o: Open) => {
    setShown(o);
    setOpen(o);
  };
  const close = () => setOpen(null);
  const dialogProps = (o: Exclude<Open, null>) => ({ open: open === o, onOpenChange: (next: boolean) => (next ? show(o) : close()) });

  const kindIcon = { pc: <DesktopIcon />, phone: <DeviceMobileIcon />, manager: <VaultIcon />, key: <UsbIcon /> } as const;
  const credentialRows = (list: Passkey[]) =>
    list.map((p) => (
      <Row key={p.id} className="pl-16">
        <span aria-hidden className="flex text-kumo-subtle [&>svg]:size-4">
          {kindIcon[p.kind] ?? <KeyIcon />}
        </span>
        <div className="grid min-w-0 flex-1 gap-0.5">
          <span className="truncate text-base text-kumo-default">{p.name}</span>
          <Meta className="text-sm">
            <>Added <LocalTimestamp timestamp={p.added} inline /></>
            {p.lastUsed ? <>Last used <LocalTimestamp timestamp={p.lastUsed} inline /></> : "Not used yet"}
          </Meta>
        </div>
        <DropdownMenu>
          <DropdownMenu.Trigger render={<Button variant="ghost" size="sm" shape="square" aria-label={`More for ${p.name}`} icon={<DotsThreeIcon />} />} />
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item
              icon={<PencilSimpleIcon />}
              onClick={() => {
                setTarget(p);
                setDraft(p.name);
                setRenameOpen(true);
              }}
            >
              Rename
            </DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item
              icon={<TrashIcon />}
              variant="danger"
              onClick={() => {
                setTarget(p);
                setDeleteOpen(true);
              }}
            >
              Delete
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>
      </Row>
    ));

  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-8">
      <ProfileSection onEdit={() => (primaryOwner || member) && show("profile")} onUsername={() => setUsernameOpen(true)} />
      <section className="grid grid-cols-[minmax(0,1fr)] gap-3">
        <SectionHeading title="Sign-in methods" />
        <Card>
          <Method
            icon={<PasswordIcon />}
            name="Password"
            detail={settings?.password ? <>Last changed <LocalTimestamp timestamp={settings.password.changedAt} inline /></> : "Not set up"}
            status={settings?.password && on()}
            action={<Button onClick={() => show("password")}>{settings?.password ? "Change password" : "Set password"}</Button>}
          />
          <Method
            icon={<KeyIcon />}
            name="Passkeys"
            detail={usable ? "Sign in with your fingerprint, face or screen lock." : "Passkeys don't work at this address. Sign in with your password here."}
            status={passkeys.length > 0 && on(`${passkeys.length} added`)}
            action={usable ? <Button icon={<PlusIcon />} onClick={() => show("passkey")}>Add passkey</Button> : null}
          />
          {credentialRows(passkeys)}
          <Method
            icon={<ShieldCheckIcon />}
            name="Authenticator app"
            detail="Asks for a code from the app after you sign in."
            status={settings?.totp && on()}
            action={settings?.totp ? <Button onClick={() => setTotpOffOpen(true)}>Turn off</Button> : <Button onClick={() => show("totp")}>Set up</Button>}
          />
          {(usable || keys.length > 0) && <Method
            icon={<UsbIcon />}
            name="Security key"
            detail="A hardware key, such as a YubiKey."
            status={keys.length > 0 && on(`${keys.length} added`)}
            action={usable ? <Button onClick={() => show("key")}>Add key</Button> : null}
          />}
          {credentialRows(keys)}
        </Card>
      </section>

      <BrowserSessions />
      <section className="grid grid-cols-[minmax(0,1fr)] gap-3">
        <SectionHeading title="Delete account" />
        <Card>
          <Method
            icon={<TrashIcon />}
            name="Delete your account"
            detail={me?.role === "Owner" ? "You are the Owner. First transfer ownership to someone else, in the Server tab under Advanced." : "Deletes your sign-in methods and your access to every device. History keeps a record."}
            action={<Button variant="secondary-destructive" disabled={!me || me.role === "Owner"} onClick={() => setDeleteAccountOpen(true)}>Delete account</Button>}
          />
        </Card>
      </section>
      </div>

      <UsernameDialog open={usernameOpen} onOpenChange={setUsernameOpen} current={me?.username ?? ""} onSave={username => actions.changeUsername(username)} />
      <DeleteAccountDialog open={deleteAccountOpen} onOpenChange={setDeleteAccountOpen} own devices={ownDevices} username={me?.username ?? ""} name={me?.name ?? ""}
        onDelete={typed => actions.deleteOwnAccount(typed)} />

      <MethodDialog {...dialogProps("profile")}>{shown === "profile" && (primaryOwner ? <ProfileForm onDone={close} /> : member && <MemberProfileForm account={member} onDone={close}
        onSaved={account => {
          setMember(account);
          // Not if the save was answered after this person signed out.
          if (me && getState().me?.id === me.id) setState({ me: { ...getState().me!, name: account.name, initials: initialsOf(account.name) } });
        }} />)}</MethodDialog>
      <MethodDialog {...dialogProps("password")}>{shown === "password" && <PasswordForm hasPassword={!!settings?.password} onDone={close} />}</MethodDialog>
      <MethodDialog {...dialogProps("passkey")}>{shown === "passkey" && <CredentialForm kind="passkey" onDone={close} />}</MethodDialog>
      <MethodDialog {...dialogProps("key")}>{shown === "key" && <CredentialForm kind="key" onDone={close} />}</MethodDialog>
      <MethodDialog {...dialogProps("totp")}>{shown === "totp" && <AuthenticatorForm onDone={close} />}</MethodDialog>

      <Dialog.Root open={renameOpen} onOpenChange={setRenameOpen}>
        <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-8">
          <form
            className="grid gap-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (target) actions.renamePasskey(target.id, draft);
              setRenameOpen(false);
            }}
          >
            <div className="grid gap-1.5">
              <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Rename</Dialog.Title>
            </div>
            <Input label={req("Name")} value={draft} onChange={(e) => setDraft(e.currentTarget.value)} maxLength={64} required autoFocus />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setRenameOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={!draft.trim()}>
                Save
              </Button>
            </div>
          </form>
          <DialogClose />
        </Dialog>
      </Dialog.Root>
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete ${target?.name ?? "passkey"}?`}
        description={settings?.password || all.length > 1 ? "You won't be able to sign in with it any more. Your other sign-in methods still work." : "This is your only way to sign in. Set a password or add another passkey first, or you won't be able to sign in again."}
        confirm="Delete"
        onConfirm={() => target && actions.deletePasskey(target.id)}
      />
      <ConfirmDialog
        open={totpOffOpen}
        onOpenChange={setTotpOffOpen}
        title="Turn off the authenticator app?"
        description="Signing in won't ask for an app code any more."
        confirm="Turn off"
        onConfirm={() => actions.disableAuthenticator()}
      />
    </>
  );
}
