import { BuildChannelBadge } from "../components/build-channel-badge";
import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Text } from "@cloudflare/kumo/components/text";
import { FingerprintIcon, KeyIcon, PasswordIcon } from "@phosphor-icons/react";
import { actions, useStore } from "../lib/store";
import { BrandMark } from "../components/shell";
import { PageCenter, req } from "../components/common";
import { BRAND } from "../lib/brand";
import { setupCodeFromLink } from "../lib/setup-code";
import { passkeysUsable } from "../lib/passkeys";

type Mode = "sign-in" | "password" | "code" | "create" | "create-password";
type Busy = "passkey" | "key" | "password" | "code" | "create" | null;

type CredentialField = { value: string; onChange: (value: string) => void };

export function CurrentPassword({ value, onChange }: CredentialField) {
  return <Input label={req("Password")} type="password" autoComplete="current-password" value={value} onChange={e => onChange(e.currentTarget.value)} required autoFocus />;
}

export function AuthenticatorCode({ value, onChange, autoFocus }: CredentialField & { autoFocus?: boolean }) {
  return (
    <Input
      label={req("Six-digit code")}
      placeholder="000 000"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9 ]{6,7}"
      maxLength={7}
      value={value}
      onChange={e => onChange(e.currentTarget.value)}
      required
      autoFocus={autoFocus}
    />
  );
}

export function SignInPage() {
  const setupNeeded = useStore((s) => s.setupNeeded);
  const setupCodeNeeded = useStore((s) => s.setupCodeNeeded);
  // The app's link carries the code; the page asks for it only without one, or after the server refused it.
  const [linkCode, setLinkCode] = useState(setupCodeFromLink);
  const [setupCode, setSetupCode] = useState("");
  const methods = useStore((s) => s.signInMethods);
  // Where passkeys can't work, a username and password is the only thing shown.
  const passkeys = passkeysUsable(methods);
  const [mode, setMode] = useState<Mode>(setupNeeded ? (passkeys ? "create" : "create-password") : passkeys ? "sign-in" : "password");
  const [busy, setBusy] = useState<Busy>(null);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const creating = mode === "create" || mode === "create-password";
  document.title = creating ? `Set up ${BRAND}` : `Sign in | ${BRAND}`;

  // Routes sends a signed-in user on to the page they asked for.
  const go = async (b: Busy, task: () => Promise<unknown>) => {
    setBusy(b);
    setError("");
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(null);
  };

  const signIn = (method: "passkey" | "key" | "password") =>
    go(method, async () => {
      const result = await actions.signIn(method, username.trim(), method === "password" ? password : undefined);
      if (result === "code") {
        setCode("");
        setMode("code");
      }
    });

  const submit = () => {
    if (mode === "sign-in") return signIn("passkey");
    if (mode === "password") return signIn("password");
    if (mode === "code") return go("code", () => actions.verifyCode(code));
    const typed = setupCode.trim() || undefined;
    const create = (pw?: string) => go("create", async () => {
      try {
        await actions.createAccount(name.trim(), username.trim(), pw, typed);
      } catch (e) {
        setLinkCode(setupCodeFromLink());
        throw e;
      }
    });
    if (mode === "create") return create();
    if (password !== confirm) return setMismatch(true);
    return create(password);
  };

  const switchTo = (next: Mode) => {
    setPassword("");
    setConfirm("");
    setMismatch(false);
    setError("");
    setMode(next);
  };

  const heading = { "sign-in": "Sign in to Remote", password: "Sign in to Remote", code: "Enter your code", create: "Set up Remote", "create-password": "Set up Remote" }[mode];

  return (
    <PageCenter>
      <LayerCard className="grid w-full max-w-sm gap-6 px-6 py-6">
        <div className="grid gap-4">
          <header className="flex items-center gap-2 text-sm font-medium">
            <BrandMark />
            {BRAND}
            <BuildChannelBadge />
          </header>
          <div className="grid gap-1">
            <Text as="h1" variant="heading" size="lg">
              {heading}
            </Text>
            <Text variant="secondary">{mode === "code" ? "Enter the six-digit code from your authenticator app." : creating ? "Create the first account. It is the Owner, who runs this server." : window.location.hostname}</Text>
          </div>
        </div>

        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) submit();
          }}
        >
          {creating && setupCodeNeeded && !linkCode && (
            <Input
              label={req("Setup code")}
              description="Shown in the Remote Server app on the computer running Remote, or by remote-server status."
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
              value={setupCode}
              onChange={(e) => setSetupCode(e.currentTarget.value)}
              maxLength={60}
              required
              autoFocus
            />
          )}
          {creating && <Input label={req("Name")} autoComplete="name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} required autoFocus={!(setupCodeNeeded && !linkCode)} />}

          {mode !== "code" && (
            <Input
              label={req("Username")}
              autoComplete={creating ? "username" : "username webauthn"}
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.currentTarget.value)}
              maxLength={32}
              placeholder={creating ? "For example, alex" : undefined}
              required
            />
          )}

          {mode === "password" && <CurrentPassword value={password} onChange={setPassword} />}

          {mode === "create-password" && (
            <>
              <Input
                label={req("Password")}
                type="password"
                autoComplete="new-password"
                placeholder="At least 12 characters"
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
                minLength={12}
                required
              />
              <Input
                label={req("Confirm password")}
                type="password"
                autoComplete="new-password"
                placeholder="Repeat the password"
                value={confirm}
                onChange={(e) => { setConfirm(e.currentTarget.value); setMismatch(false); }}
                error={mismatch ? "The passwords don't match." : undefined}
                minLength={12}
                required
              />
            </>
          )}

          {mode === "code" && <AuthenticatorCode value={code} onChange={setCode} autoFocus />}

          {error && <p role="alert" className="m-0 text-base text-kumo-danger [overflow-wrap:anywhere]">{error}</p>}

          <div className="grid gap-2">
            {mode === "sign-in" && (
              <>
                <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy === "passkey"} className="w-full justify-center">
                  Continue with passkey
                </Button>
                {/* The server asks for a security key apart from a passkey, so it is offered once one is added. */}
                {methods.key && <Button type="button" icon={<KeyIcon />} loading={busy === "key"} className="w-full justify-center"
                  onClick={() => { if (!busy && username.trim()) void signIn("key"); }}>
                  Use a security key
                </Button>}
                <Button type="button" icon={<PasswordIcon />} className="w-full justify-center" onClick={() => switchTo("password")}>
                  Use a password instead
                </Button>
              </>
            )}
            {mode === "password" && (
              <>
                <Button type="submit" variant="primary" loading={busy === "password"} className="w-full justify-center">
                  Sign in
                </Button>
                {passkeys && <Button type="button" className="w-full justify-center" onClick={() => switchTo("sign-in")}>
                  Use a passkey instead
                </Button>}
              </>
            )}
            {mode === "code" && (
              <>
                <Button type="submit" variant="primary" loading={busy === "code"} className="w-full justify-center">
                  Verify
                </Button>
                <Button type="button" className="w-full justify-center" onClick={() => switchTo(passkeys ? "sign-in" : "password")}>
                  Back
                </Button>
              </>
            )}
            {mode === "create" && (
              <>
                <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy === "create"} className="w-full justify-center">
                  Create with passkey
                </Button>
                <Button type="button" icon={<PasswordIcon />} className="w-full justify-center" onClick={() => switchTo("create-password")}>
                  Use a password instead
                </Button>
              </>
            )}
            {mode === "create-password" && (
              <>
                <Button type="submit" variant="primary" loading={busy === "create"} className="w-full justify-center">
                  Create account
                </Button>
                {passkeys && <Button type="button" icon={<FingerprintIcon />} className="w-full justify-center" onClick={() => switchTo("create")}>
                  Use a passkey instead
                </Button>}
              </>
            )}
          </div>
        </form>

        {!creating && mode !== "code" && (
          <Text variant="secondary" size="sm">New here? Ask the person who runs this Remote for an invitation link.</Text>
        )}
      </LayerCard>
    </PageCenter>
  );
}
