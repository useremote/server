// "Confirm it's you": the owner proves who they are again before an action that needs a recent sign-in (the
// terminal, invitations, approvals, wider permissions, pairing, signing out other browsers). The server answers such
// actions with 403 { reverify: true } when the last proof is more than a few minutes old.
import { passkeysUsable } from "../lib/passkeys";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { FingerprintIcon } from "@phosphor-icons/react";
import { useStore } from "../lib/store";
import { authenticatePasskey, call, setStepUpHandler } from "../lib/remote-backend";
import type { AuthSettings } from "../lib/types";
import { AuthenticatorCode, CurrentPassword } from "../pages/sign-in";
import { DialogClose } from "./common";

export type Methods = AuthSettings & { passkeys: unknown[] };

/** The dialog itself. `methods` opens it. */
export function ConfirmIdentity({ methods, description, proof, cancel, retry }: {
  methods?: Methods; description: string; proof?: string; cancel: () => void; retry: () => void;
}) {
  const signInMethods = useStore(s => s.signInMethods);
  const [busy, setBusy] = useState<"passkey" | "password" | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const reset = () => {
    setPassword("");
    setCode("");
    setError("");
  };
  const close = () => {
    reset();
    cancel();
  };
  const confirm = async (method: NonNullable<typeof busy>) => {
    if (busy) return;
    setBusy(method);
    setError("");
    try {
      if (method === "passkey") await authenticatePasskey("reverify");
      else await call("POST", "/api/auth/reverify/password", { password, code });
      reset();
      retry();
    } catch (e) {
      setCode("");
      setError(e instanceof Error ? e.message : "Couldn't confirm your identity. Try again.");
    } finally {
      setBusy(null);
    }
  };
  // A strong confirmation (deleting an account, when the account has a passkey or an authenticator app) refuses a
  // password alone, so the password form is offered only with its authenticator code.
  const showPassword = !!methods?.password && (proof !== "strong" || !!methods.totp);
  return (
    <Dialog.Root open={!!methods} onOpenChange={open => { if (!open && !busy) close(); }}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-5 p-6">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Confirm it's you</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">{description}</Dialog.Description>
        </div>
        {showPassword && methods && (
          <form className="grid gap-4" onSubmit={e => { e.preventDefault(); void confirm("password"); }}>
            <CurrentPassword value={password} onChange={setPassword} />
            {methods.totp && <AuthenticatorCode value={code} onChange={setCode} />}
            <Button className="w-full justify-center" variant="primary" type="submit" disabled={!!busy} loading={busy === "password"}>Confirm</Button>
          </form>
        )}
        {error && <p role="alert" className="text-sm text-kumo-danger">{error}</p>}
        <div className="grid gap-2">
          {!!methods?.passkeys.length && passkeysUsable(signInMethods) && (
            <Button className="w-full justify-center" variant={showPassword ? "secondary" : "primary"} icon={<FingerprintIcon />} disabled={!!busy} loading={busy === "passkey"} onClick={() => void confirm("passkey")}>
              Continue with passkey
            </Button>
          )}
          <Button className="w-full justify-center" variant="ghost" disabled={!!busy} onClick={close}>Cancel</Button>
        </div>
        <DialogClose disabled={!!busy} />
      </Dialog>
    </Dialog.Root>
  );
}

/**
 * Mounted once. When an action needs a recent sign-in, the backend asks here: the dialog opens, and the action is
 * retried once the owner has confirmed, or given up when they cancel.
 */
export function StepUpDialog() {
  const [pending, setPending] = useState<{ methods: Methods; reason: string; proof?: string; done: (confirmed: boolean) => void }>();
  useEffect(() => setStepUpHandler(async (reason, proof) => {
    const methods = await call<Methods>("GET", "/api/auth/settings");
    return new Promise<boolean>(resolve => setPending({ methods, reason, proof, done: resolve }));
  }), []);
  const finish = (confirmed: boolean) => {
    pending?.done(confirmed);
    setPending(undefined);
  };
  return (
    <ConfirmIdentity
      methods={pending?.methods}
      description={`${pending?.reason ?? ""} You won't be asked again for a few minutes.`.trim()}
      proof={pending?.proof}
      cancel={() => finish(false)}
      retry={() => finish(true)}
    />
  );
}
