import { BuildChannelBadge } from "../components/build-channel-badge";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Text } from "@cloudflare/kumo/components/text";
import { FingerprintIcon, PasswordIcon } from "@phosphor-icons/react";
import { actions, useStore } from "../lib/store";
import { call, register } from "../lib/remote-backend";
import { PageCenter, req } from "../components/common";
import { passkeysUsable } from "../lib/passkeys";

// Fragments stay out of HTTP logs. Keep the token only for this page's lifetime.
const token = location.pathname === "/invitation" ? location.hash.slice(1) : "";
if (token) history.replaceState(null, "", "/invitation");

/** create: a new account from this link. password and authenticator: someone who already has an account and signs in to accept it. */
type Mode = "create" | "create-password" | "password" | "authenticator";
type Preview = { pin: boolean; pinTries: number };

export function InvitationPage() {
  const me = useStore(s => s.me);
  const [preview, setPreview] = useState<Preview | null>(null);
  const methods = useStore(s => s.signInMethods);
  const passkeys = passkeysUsable(methods);
  const [mode, setMode] = useState<Mode>(() => passkeys ? "create" : "create-password");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [pin, setPin] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"passkey" | "password" | null>(null);
  const [error, setError] = useState("");
  /** Why the link can't be used: the server's words when it answered, or null while it is fine or still checking. */
  const [unusable, setUnusable] = useState<{ reason: string; offline: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) return;
    setUnusable(null);
    call<Preview>("POST", "/api/invitations/preview", { token }).then(setPreview, e => {
      // fetch itself failing means the server wasn't reached; anything else is the server saying no.
      const offline = e instanceof TypeError;
      setUnusable({ offline, reason: offline ? "Check your internet connection, then try again." : e instanceof Error ? e.message : "This invitation is invalid or expired." });
    });
  }, [attempt]);

  const accept = async () => {
    await call("POST", "/api/invitations/accept", { token, pin });
    location.replace("/devices");
  };

  const run = async (kind: "passkey" | "password", task: () => Promise<void>) => {
    setBusy(kind);
    setError("");
    try {
      await task();
    } catch (e) {
      if (e instanceof Error && "pinTries" in e && typeof e.pinTries === "number") {
        setPreview({ pin: true, pinTries: e.pinTries });
        setPin("");
      }
      setError(e instanceof Error ? e.message : "Please try again.");
    } finally {
      setBusy(null);
    }
  };

  const details = { token, pin, name: name.trim(), username: username.trim().toLowerCase() };
  // The browser asks, the account is made, and the person waits for approval. Its sheet offers security keys too.
  const withPasskey = () =>
    run("passkey", async () => {
      const body = await register("/api/member/register", { ...details, kind: "passkey" }, "passkey");
      await call("POST", "/api/member/register/verify", body);
      location.replace("/devices");
    });
  const withPassword = () =>
    run("password", async () => {
      if (password !== again) throw new Error("The passwords don't match.");
      await call("POST", "/api/member/register", { ...details, password });
      location.replace("/devices");
    });
  // Someone who already has an account signs in and takes this invitation too. An authenticator app asks for its code.
  const signInAndAccept = () =>
    run("password", async () => {
      const result = mode === "password"
        ? await call<{ me?: { pendingApproval?: boolean }; needsCode?: boolean }>("POST", "/api/auth/login/password", { username: username.trim().toLowerCase(), password })
        : await call<{ me?: { pendingApproval?: boolean }; needsCode?: boolean }>("POST", "/api/auth/login/code", { code });
      if (result.needsCode) { setMode("authenticator"); setCode(""); return; }
      if (token && !result.me?.pendingApproval) await accept();
      else location.replace("/devices");
    });

  const submit = () => {
    if (busy || preview?.pinTries === 3) return;
    if (me) return void run("password", async () => { if (token) await accept(); else location.replace("/devices"); });
    if (mode === "create") return void withPasskey();
    if (mode === "create-password") return void withPassword();
    return void signInAndAccept();
  };

  const exhausted = preview?.pinTries === 3;
  const pinField = token && preview?.pin && (
    <div className="grid gap-2">
      <Input disabled={exhausted} label={req("PIN")} autoComplete="off" spellCheck={false} maxLength={6} pattern="[A-Za-z0-9]{6}" value={pin}
      onChange={e => setPin(e.currentTarget.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase())} required />
      {/* The same row of dots as pairing on the computer: a red dot for each wrong PIN, from the left. */}
      <div role="status" className="flex w-fit gap-1.5">
        <span className="sr-only">{Math.max(0, 3 - preview.pinTries)} of 3 attempts left</span>
        {[0, 1, 2].map(i => <span key={i} aria-hidden className={`size-1.5 rounded-full ${i < preview.pinTries ? "bg-kumo-danger" : "bg-kumo-line"}`} />)}
      </div>
    </div>
  );
  const switchMode = (next: Mode) => { setMode(next); setPassword(""); setAgain(""); setCode(""); setError(""); };

  if (token && unusable) {
    return (
      <PageCenter>
        <LayerCard className="grid w-full max-w-sm gap-5 px-6 py-5">
          <div className="grid gap-1.5">
            <Text as="h1" variant="heading" size="lg">{unusable.offline ? "Couldn't reach Remote" : "This invitation can't be used"}</Text>
            <Text variant="secondary">{unusable.reason}</Text>
            {!unusable.offline && <Text variant="secondary">Invitations work once and last ten minutes. Ask the person who invited you for a new link and PIN.</Text>}
          </div>
          <div className="grid gap-2">
            {unusable.offline && <Button variant="primary" onClick={() => setAttempt(a => a + 1)}>Try again</Button>}
            <Button onClick={() => location.assign("/sign-in")}>I already have an account</Button>
          </div>
        </LayerCard>
      </PageCenter>
    );
  }

  if (!token && !me) {
    return (
      <PageCenter>
        <LayerCard className="grid w-full max-w-sm gap-5 px-6 py-5">
          <Text as="h1" variant="heading" size="lg">This invitation link is incomplete</Text>
          <Text variant="secondary">Ask the person who invited you for a new link. Invitations work once and last ten minutes.</Text>
          <Button variant="primary" onClick={() => location.assign("/sign-in")}>Go to sign in</Button>
        </LayerCard>
      </PageCenter>
    );
  }

  return (
    <PageCenter>
      <LayerCard className="grid w-full max-w-sm gap-5 px-6 py-5">
        <header className="flex items-center gap-2 text-sm font-medium">
          Remote
          <BuildChannelBadge />
        </header>
        <div className="grid gap-1">
          <Text as="h1" variant="heading" size="lg">{token ? "You're invited to Remote" : "Sign in to Remote"}</Text>
          {token && !me && (mode === "create" || mode === "create-password") && (
            <Text variant="secondary">An owner or admin approves your access after you sign up.</Text>
          )}
          {token && !preview && <Text variant="secondary" role="status">Checking your invitation</Text>}
        </div>
        <form className="grid gap-4 text-base" onSubmit={e => { e.preventDefault(); submit(); }}>
          {me ? <Text>Signed in as {me.name} ({me.username})</Text> : mode === "create" || mode === "create-password" ? <>
            <Input label={req("Name")} autoComplete="name" maxLength={80} value={name} onChange={e => setName(e.currentTarget.value)} required />
            <Input label={req("Username")} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} value={username}
              description="3 to 32 letters, digits, dots, hyphens or underscores."
              onChange={e => setUsername(e.currentTarget.value.toLowerCase())} required />
            {mode === "create-password" && <>
              <Input label={req("Password")} type="password" autoComplete="new-password" placeholder="At least 12 characters" minLength={12} value={password} onChange={e => setPassword(e.currentTarget.value)} required />
              <Input label={req("Confirm password")} type="password" autoComplete="new-password" placeholder="Repeat the password" minLength={12} value={again} onChange={e => setAgain(e.currentTarget.value)} required />
            </>}
          </> : mode === "password" ? <>
            <Input label={req("Username")} autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={e => setUsername(e.currentTarget.value)} required />
            <Input label={req("Password")} type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.currentTarget.value)} required />
          </> : (
            <Input label={req("Six-digit code")} autoComplete="one-time-code" inputMode="numeric" pattern="[0-9 ]{6,7}" maxLength={7} value={code} onChange={e => setCode(e.currentTarget.value)} required autoFocus />
          )}
          {pinField}
          {error && <p role="alert" className="text-kumo-danger">{error}</p>}
          {exhausted && <>
            <Text variant="secondary">Ask the person who invited you for a new link and PIN.</Text>
            <Button type="button" onClick={() => location.assign(me ? "/devices" : "/sign-in")}>{me ? "Open devices" : "I already have an account"}</Button>
          </>}
          <div className="grid gap-2" hidden={exhausted}>
            {me && <>
              <Button type="submit" variant="primary" loading={busy !== null} disabled={!!token && !preview}>{token ? "Accept invitation" : "Open devices"}</Button>
              <Button type="button" onClick={() => { switchMode(passkeys ? "create" : "create-password"); void actions.signOut(); }}>Switch account</Button>
            </>}
            {!me && mode === "create" && <>
              <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy === "passkey"} disabled={!preview} className="w-full justify-center">Continue with passkey</Button>
              <Button type="button" icon={<PasswordIcon />} disabled={!preview} className="w-full justify-center" onClick={() => switchMode("create-password")}>Use a password instead</Button>
              <Button type="button" variant="ghost" className="w-full justify-center" onClick={() => switchMode("password")}>I already have an account</Button>
            </>}
            {!me && mode === "create-password" && <>
              <Button type="submit" variant="primary" loading={busy === "password"} disabled={!preview} className="w-full justify-center">Create account</Button>
              {passkeys && <Button type="button" className="w-full justify-center" onClick={() => switchMode("create")}>Use a passkey instead</Button>}
              <Button type="button" variant="ghost" className="w-full justify-center" onClick={() => switchMode("password")}>I already have an account</Button>
            </>}
            {!me && (mode === "password" || mode === "authenticator") && <>
              <Button type="submit" variant="primary" loading={busy === "password"} className="w-full justify-center">{mode === "password" ? "Sign in" : "Verify"}</Button>
              <Button type="button" variant="ghost" className="w-full justify-center" onClick={() => switchMode(passkeys ? "create" : "create-password")}>Create a new account instead</Button>
            </>}
          </div>
        </form>
      </LayerCard>
    </PageCenter>
  );
}
