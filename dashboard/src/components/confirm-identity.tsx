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
  methods?: Methods; description?: string; proof?: string; cancel: () => void; retry: () => void;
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
  const showPasskey = !!methods?.passkeys.length && passkeysUsable(signInMethods);
  // Only a passkey would do, and the browser can't use one at this address.
  const stuck = !!methods?.passkeys.length && !showPassword && !showPasskey;
  return (
    <Dialog.Root open={!!methods} onOpenChange={open => { if (!open && !busy) close(); }}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Confirm it's you</Dialog.Title>
          {(stuck || description) && <Dialog.Description className="text-base text-kumo-subtle">
            {stuck ? "Your passkey doesn't work at this address. Open Remote at the address where you added it, then try again." : description}
          </Dialog.Description>}
        </div>
        {showPassword && methods && (
          <form id="confirm-identity" className="grid gap-4" onSubmit={e => { e.preventDefault(); void confirm("password"); }}>
            <CurrentPassword value={password} onChange={setPassword} />
            {methods.totp && <AuthenticatorCode value={code} onChange={setCode} />}
          </form>
        )}
        {error && <p role="alert" className="text-base text-kumo-danger">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={!!busy} onClick={close}>{stuck ? "Close" : "Cancel"}</Button>
          {showPasskey && (
            <Button variant={showPassword ? "secondary" : "primary"} icon={<FingerprintIcon />} disabled={!!busy} loading={busy === "passkey"} onClick={() => void confirm("passkey")}>
              {showPassword ? "Use passkey" : "Continue with passkey"}
            </Button>
          )}
          {showPassword && <Button variant="primary" type="submit" form="confirm-identity" disabled={!!busy} loading={busy === "password"}>Confirm</Button>}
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
  const [pending, setPending] = useState<{ methods: Methods; reason?: string; proof?: string; done: (confirmed: boolean) => void }>();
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
      description={pending?.reason}
      proof={pending?.proof}
      cancel={() => finish(false)}
      retry={() => finish(true)}
    />
  );
}
