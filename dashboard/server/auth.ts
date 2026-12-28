// Remote's sign-in routes. Cloudflare Access is the first sign-in; this is the second.
// People are told apart by username. There are three ways in, each with its own option on the sign-in page: a
// password, a passkey (built in, synced or on a phone) and a security key (a separate, cross-platform WebAuthn
// authenticator). An account with an authenticator app is asked for its code after any of them.
//
// Public:
//   GET  /api/auth/session           { me, setupNeeded, methods, passkeysWork }: me is null without a valid session
//   POST /api/auth/login/options     passkey or security key, step 1: { username, method: "passkey" | "key" }
//   POST /api/auth/login/verify      passkey or security key, step 2: starts a session, or answers { needsCode }
//   POST /api/auth/login/password    username and password; may answer { needsCode } for the authenticator step
//   POST /api/auth/login/code        six-digit authenticator code after the password, passkey or security key
//   GET  /api/auth/session           also says whether creating the Owner needs the setup code (setup-secret.ts)
//   POST /api/auth/setup/options     create the Owner with a passkey, step 1 (only while there is no Owner; needs the
//                                    setup code as setupCode, except from this computer in local mode)
//   POST /api/auth/setup/verify      create the Owner with a passkey, step 2
//   POST /api/auth/setup/password    create the Owner with a password (setupCode as above)
//   POST /api/auth/logout            ends the session
// Signed in only:
//   PATCH  /api/profile              name
//   GET    /api/auth/settings        what Account > Authentication shows
//   POST   /api/passkeys/options     add a passkey or security key, step 1
//   POST   /api/passkeys/verify      add a passkey or security key, step 2
//   PATCH  /api/passkeys/:id         rename
//   DELETE /api/passkeys/:id         delete, unless it's the last way to sign in
//   PUT    /api/password             set or change the password
//   POST   /api/totp/setup           authenticator app, step 1: secret and QR code
//   POST   /api/totp/verify          authenticator app, step 2: confirm a code to turn it on
//   DELETE /api/totp                 turn the authenticator app off
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { attempt, checkCodeRate, checkStart, countFailure, countSignInFailure, recordCodeFailure, reserve, reserveSignIn, reverified, sessionHash, signedInPerson } from "./reverify.ts";
import { config } from "./config.ts";
import { HttpError, cookie, cookies, jsonBody, send, text, type Routes, site } from "./http.ts";
import { clearPending, peekPending, startPending, takePending, type Pending } from "./pending.ts";
import { checkNewPassword, DUMMY_HASH, hashPassword, verifyPassword } from "./password.ts";
import { accountLabel, groupSecret, newSecret, qrDataUrl, verifyCode } from "./totp.ts";
import { clientName, clientAddress, failedSignIn } from "./activity.ts";
import { accountFor } from "./members.ts";
import { isUsername, normalizeUsername, USERNAME_HELP } from "./usernames.ts";
import { clearSetupSecret, ensureSetupSecret, setupSecretMatches, trustedLocalSetup } from "./setup-secret.ts";
import { dataDirOf } from "./server-config.ts";
import {
  accessEnd, accountByUsername, changeCredentials, createSession, requireRevision, endOtherSessions, endSession, load, identity, memberAccount, memberSession, newAccountId,
  hashToken, ownerUserId, pendingApproval, requireStepUp, requireStrongStepUp, roleOf, sessionIsValid, update, usernameOf,
  type AuthData, type MemberAccount, type Owner, type Person, type Role, type StoredPasskey, type Verified,
} from "./store.ts";

// ---------- helpers ----------

const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "?";

/** What the page knows about whoever is signed in, here and in the dashboard snapshot (devices.ts). */
export function selfView(d: AuthData, person: Person, token?: string) {
  const role: Role = roleOf(d, person.id);
  const end = role === "Owner" ? null : accessEnd(d, person.id);
  return {
    id: person.id, name: person.name, initials: initialsOf(person.name), username: person.username, role, primaryOwner: role === "Owner",
    // When their access ends, so the person sees the countdown too. The Owner never has one.
    expiresAt: end === null ? null : new Date(end).toISOString(),
    ...(token === undefined ? {} : { pendingApproval: pendingApproval(d, token) }),
  };
}

function profile(body: { name?: unknown }): { name: string } {
  const name = text(body.name);
  if (!name || name.length > 80) throw new HttpError(400, "Enter a name of up to 80 characters.");
  return { name };
}

function setupDetails(body: { name?: unknown; username?: unknown }): { name: string; username: string } {
  const username = normalizeUsername(body.username);
  if (!isUsername(username)) throw new HttpError(400, USERNAME_HELP);
  return { ...profile(body), username };
}

const pad = (n: number) => String(n).padStart(2, "0");
/** The browser names new credentials in its own time zone; this is the fallback. */
function credentialName(value: unknown, kind: "passkey" | "key"): string {
  const name = text(value);
  if (name && name.length <= 64) return name;
  const d = new Date();
  return `${kind === "key" ? "Security key" : "Passkey"} ${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const listCredentials = (passkeys: StoredPasskey[]) =>
  passkeys.map(({ id, name, kind, createdAt, lastUsedAt }) => ({ id, name, kind, createdAt, lastUsedAt: lastUsedAt ?? null }));

function settings(d: AuthData, id?: string) {
  const auth = id === undefined ? d : memberAccount(d, id);
  return {
    passkeys: listCredentials(auth?.passkeys ?? []),
    password: auth?.password ? { changedAt: auth.password.changedAt } : null,
    totp: auth?.totp ? { enabledAt: auth.totp.enabledAt } : null,
  };
}

function currentAccount(req: IncomingMessage, d: AuthData) {
  const person = identity(cookies(req)[config.sessionCookie], d);
  if (!person) throw new HttpError(401, "Sign in again.");
  return { person, member: person.id === ownerUserId(d) ? undefined : person.id };
}

function sessionView(token: string, d = load()) {
  const person = identity(token, d);
  return person ? selfView(d, person, token) : null;
}

function signedIn(req: IncomingMessage, res: ServerResponse, revision: string, finish?: (data: AuthData) => void, how?: Verified) {
  const token = createSession(revision, finish, clientAddress(req), clientName(req.headers["user-agent"]), undefined, how);
  send(res, 200, { me: sessionView(token) }, [cookie(config.sessionCookie, token, config.sessionMs / 1000), clearPending]);
}

function registrationOptions(req: IncomingMessage, person: Pick<Person, "id" | "username" | "name">, existing: StoredPasskey[], kind: "passkey" | "key") {
  return generateRegistrationOptions({
    rpName: config.rpName,
    rpID: site(req).rpID,
    userID: Buffer.from(person.id, "base64url"),
    userName: person.username,
    userDisplayName: person.name,
    attestationType: "none",
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports })),
    // Passkeys are discoverable and usually built in or synced. Security keys are separate hardware.
    authenticatorSelection:
      kind === "key"
        ? { authenticatorAttachment: "cross-platform", residentKey: "discouraged", userVerification: "required" }
        : { residentKey: "required", userVerification: "required" },
    preferredAuthenticatorType: kind === "key" ? "securityKey" : undefined,
    timeout: config.ceremonyMs,
  });
}

async function verifyNew(req: IncomingMessage, response: RegistrationResponseJSON | undefined, p: Pending): Promise<StoredPasskey> {
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: response!,
      expectedChallenge: p.challenge!,
      expectedOrigin: site(req).origin,
      expectedRPID: site(req).rpID,
      requireUserVerification: true,
    });
  } catch {
    throw new HttpError(400, "Remote couldn't save that passkey.");
  }
  if (!result.verified) throw new HttpError(400, "Remote couldn't save that passkey.");
  const { credential, credentialBackedUp } = result.registrationInfo;
  const kind = p.credentialKind ?? "passkey";
  return {
    id: credential.id,
    name: credentialName(p.name, kind),
    // Synced passkeys live in a password manager; hybrid ones on a phone; the rest on this computer.
    kind: kind === "key" ? "key" : credentialBackedUp ? "manager" : credential.transports?.includes("hybrid") ? "phone" : "pc",
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter,
    transports: credential.transports,
    createdAt: new Date().toISOString(),
  };
}

/**
 * The credential offered for a username that has none for this method. It is made from the name with a key kept in the
 * account file, so asking twice, or after a restart, gives the same answer, as a real account does. It looks like a real
 * one too, so the prompt doesn't tell which usernames exist.
 */
function standInCredential(username: string, method: "passkey" | "key") {
  const key = load().standInKey ?? update(d => d.standInKey ??= randomBytes(32).toString("base64url"));
  const mac = (part: string) => createHmac("sha256", Buffer.from(key, "base64url")).update(JSON.stringify([part, method, username.toLowerCase()])).digest();
  const kinds = method === "key" ? [["usb"], ["nfc", "usb"]] : [["internal"], ["hybrid", "internal"]];
  return { id: mac("id").toString("base64url"), transports: kinds[mac("transports")[0]! % kinds.length] as StoredPasskey["transports"] };
}

/**
 * The browser's prompt. Signing in asks for a username and one method: a passkey or a security key, so each has its own
 * button and neither is offered the other's credentials. Confirming inside a session (`session`) accepts either.
 * An unknown username, or one without that method, gets a prompt just like a known one, and fails when answered.
 */
async function passkeyOptions(req: IncomingMessage, res: ServerResponse, session?: string, username = "", method?: "passkey" | "key") {
  const d = load();
  const { owner, revision } = d;
  if (!owner) throw noOwner();
  if (!session && !username) throw new HttpError(400, "Enter your username.");
  // A username is turned into an id here, once. A name nobody has gets the same prompt as a real one, and fails when answered.
  const found = accountByUsername(d, username);
  const member = session ? currentAccount(req, d).member : found?.owner ? undefined : found?.id ?? "";
  const all = member === undefined ? d.passkeys : memberAccount(d, member)?.passkeys ?? [];
  const passkeys = session || !method ? all : all.filter((p) => (p.kind === "key") === (method === "key"));
  if (session && !passkeys.length) throw new HttpError(409, "No passkey is set up yet. Sign in another way, then add one in Account settings.");
  const options = await generateAuthenticationOptions({
    rpID: site(req).rpID,
    allowCredentials: passkeys.length ? passkeys.map((p) => ({ id: p.id, transports: p.transports })) : [standInCredential(username, method === "key" ? "key" : "passkey")],
    userVerification: "required",
    timeout: config.ceremonyMs,
  });
  send(res, 200, options, [startPending({ kind: session ? "reverify" : "login", session, member, revision, challenge: options.challenge,
    ...(session ? {} : { method: method === "key" ? "key" : "passkey" }) })]);
}

async function verifyPasskey(req: IncomingMessage, res: ServerResponse, reverify = false) {
  const response = (await jsonBody<AuthenticationResponseJSON>(req)) as AuthenticationResponseJSON;
  const p = takePending(req, reverify ? "reverify" : "login");
  if (reverify && p.session !== sessionHash(req)) throw new HttpError(403, "This prompt belongs to another session.");
  const data = load();
  const { owner } = data;
  const credentials = (d: AuthData) => p.member === undefined ? d.passkeys : memberAccount(d, p.member)?.passkeys ?? [];
  // A passkey can't sign in through the security key option, or the other way round.
  const passkey = credentials(data).find((x) => x.id === response?.id && (reverify || (x.kind === "key") === (p.method === "key")));
  const refuse = (message: string) => {
    if (owner && !reverify) failedSignIn(owner.id, p.member === undefined ? owner.username : usernameOf(data, p.member) || "Unknown", p.method === "key" ? "Security key sign-in failed" : "Passkey sign-in failed", clientAddress(req));
    return new HttpError(401, message);
  };
  if (!owner || !passkey) throw refuse("That passkey isn't registered with Remote.");
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: p.challenge!,
      expectedOrigin: site(req).origin,
      expectedRPID: site(req).rpID,
      requireUserVerification: true,
      credential: { id: passkey.id, publicKey: Buffer.from(passkey.publicKey, "base64url"), counter: passkey.counter, transports: passkey.transports },
    });
  } catch {
    throw refuse("Remote couldn't verify that passkey.");
  }
  if (!result.verified) throw refuse("Remote couldn't verify that passkey.");
  const finish = (d: AuthData) => {
    requireRevision(d, p.revision);
    const current = credentials(d).find((key) => key.id === passkey.id);
    if (!current || current.counter !== passkey.counter) throw new HttpError(409, "Passkey changed. Sign in again.");
    current.counter = result.authenticationInfo.newCounter;
    current.lastUsedAt = new Date().toISOString();
  };
  if (!reverify) {
    const account = p.member === undefined ? data : memberAccount(data, p.member);
    if (account?.totp) {
      // A passkey or security key is the first step. An account with an authenticator app is asked for its code too.
      checkCodeRate(req, p.member ?? ownerUserId(data));
      update(finish);
      return send(res, 200, { needsCode: true }, [startPending({ kind: "code", revision: p.revision, member: p.member, method: p.method ?? "passkey", credentialId: passkey.id })]);
    }
    if (p.member === undefined) return signedIn(req, res, p.revision, finish, "passkey");
    const token = memberSession(p.member, finish, clientAddress(req), clientName(req.headers["user-agent"]), undefined, "passkey");
    return send(res, 200, { me: sessionView(token) }, [cookie(config.sessionCookie, token, config.sessionMs / 1000), clearPending]);
  }
  reverified(req, p.revision, "Passkey", finish, undefined, "passkey");
  send(res, 204, undefined, [clearPending]);
}

const noOwner = () => new HttpError(409, "Remote hasn't been set up yet.");
const ownerExists = () => new HttpError(409, "Remote is already set up. Sign in instead.");

const listener = () => ({ host: config.host, origin: config.origin, trustProxy: config.trustProxy });
const setupDir = () => dataDirOf(config.authFile);
/** Whether creating the Owner from this request needs the setup code (setup-secret.ts). */
const setupCodeNeeded = (req: IncomingMessage) => !trustedLocalSetup(req, listener());

/** Refuses to create the Owner without the setup code, unless the request is from this computer in local mode. */
function requireSetupAccess(req: IncomingMessage, code: unknown) {
  if (!setupCodeNeeded(req)) return;
  // Made here too in case it was deleted while the server runs, so the app and CLI always have one to show.
  ensureSetupSecret(setupDir());
  if (!setupSecretMatches(setupDir(), code))
    throw new HttpError(403, code ? "That setup code isn't right. Open the dashboard from the Remote Server app, or copy the code it shows." : "Enter the setup code from the Remote Server app.", { setupCodeNeeded: true });
}

// ---------- public routes ----------

/** Browsers refuse passkeys and security keys on a certificate they don't trust, such as this server's own, and on a numeric address. */
export const passkeysWork = ({ tls, rpID }: { tls: boolean; rpID: string }) => !tls && !isIP(rpID.replace(/^\[|\]$/g, ""));

export const publicRoutes: Routes = {
  "GET /api/auth/session": async (req, res) => {
    const d = load();
    const token = cookies(req)[config.sessionCookie];
    const keys = [d.passkeys, ...(d.members ?? []).map(m => m.passkeys ?? [])].flat();
    send(res, 200, {
      me: token ? sessionView(token, d) : null,
      setupNeeded: !d.owner,
      setupCodeNeeded: !d.owner && setupCodeNeeded(req),
      passkeysWork: passkeysWork(config),
      methods: { passkey: keys.some(k => k.kind !== "key"), key: keys.some(k => k.kind === "key"), password: !!d.password || !!d.members?.some(m => m.password) },
    });
  },

  "POST /api/auth/login/options": async (req, res) => {
    const body = await jsonBody<{ username?: string; method?: string }>(req);
    await passkeyOptions(req, res, undefined, normalizeUsername(body.username), body.method === "key" ? "key" : "passkey");
  },
  "POST /api/auth/login/verify": async (req, res) => verifyPasskey(req, res),

  "POST /api/auth/login/password": async (req, res) => {
    const body = await jsonBody<{ username: string; password: string }>(req);
    // Hold a place in the limit before the slow hash, so simultaneous guesses count against it too.
    const username = normalizeUsername(body.username);
    // A name nobody has is limited like a real one, so the limit doesn't tell which usernames exist.
    const account = accountByUsername(load(), username)?.id ?? "name:" + username.slice(0, 100);
    const release = reserveSignIn(account);
    let ok: boolean, owner: Owner | null, password: AuthData["password"], totp: AuthData["totp"], revision: string;
    let member: MemberAccount | undefined, anyPassword: boolean;
    try {
      let members: AuthData["members"];
      ({ owner, password, totp, revision, members } = load());
      const given = typeof body.password === "string" ? body.password : "";
      const ownerMatches = !!owner && owner.username === username;
      // Invited members sign in here too, with the password they made when they accepted. One hash either way.
      member = ownerMatches ? undefined : members?.find(m => m.username === username && m.password);
      anyPassword = !!password || !!members?.some(m => m.password);
      const stored = password && ownerMatches ? password.hash : member?.password?.hash ?? DUMMY_HASH;
      const right = await verifyPassword(given, stored);
      ok = right && !!password && ownerMatches;
      if (!right) member = undefined;
      if (!ok && !member) {
        // Only the username that was tried is kept, never the password.
        // Counted whether or not there is an owner yet, so guessing can't go faster before setup or after a reset.
        countSignInFailure(account);
        if (owner) failedSignIn(owner.id, username, "Password sign-in failed", clientAddress(req));
      }
    } finally {
      release();
    }
    if (member) {
      if (member.totp) {
        checkCodeRate(req, member.id);
        requireRevision(load(), revision);
        return send(res, 200, { needsCode: true }, [startPending({ kind: "code", revision, member: member.id, method: "password", passwordHash: member.password!.hash })]);
      }
      const token = memberSession(member.id, d => {
        if (memberAccount(d, member!.id)?.totp) throw new HttpError(409, "Sign in again.");
      }, clientAddress(req), clientName(req.headers["user-agent"]), member.password!.hash, "password");
      return send(res, 200, { me: sessionView(token) }, [cookie(config.sessionCookie, token, config.sessionMs / 1000), clearPending]);
    }
    if (!ok) {
      throw new HttpError(401, anyPassword ? "That username and password don't match." : "Password sign-in isn't set up. Sign in with a passkey, then set a password in Account settings.");
    }
    if (totp) {
      // Wrong codes are limited across sign-ins too: while this network's or the account's limit is reached, no new code step starts.
      checkCodeRate(req, ownerUserId({ owner }));
      requireRevision(load(), revision);
      return send(res, 200, { needsCode: true }, [startPending({ kind: "code", revision, method: "password" })]);
    }
    signedIn(req, res, revision, undefined, "password");
  },

  "POST /api/auth/login/code": async (req, res) => {
    const { code } = await jsonBody<{ code: string }>(req);
    const step = peekPending(req, "code");
    const data = load();
    const { owner } = data;
    const auth = step.p.member === undefined ? data : memberAccount(data, step.p.member);
    const totp = auth?.totp;
    if (!owner || !totp) throw new HttpError(409, "The authenticator app was turned off. Sign in again.");
    const account = step.p.member ?? ownerUserId(data);
    // One budget for wrong codes across every sign-in from this network, not only this one's five tries (reverify.ts).
    try {
      checkCodeRate(req, account);
    } catch (e) {
      step.done();
      throw e;
    }
    const used = verifyCode(totp.secret, code, totp.lastStep);
    if (used === null) {
      recordCodeFailure(req, owner.id, account, usernameOf(data, account) || "Unknown");
      step.fail("That code isn't right. Check your authenticator app and try again.");
    }
    step.done();
    const finish = (d: AuthData) => {
      requireRevision(d, step.p.revision);
      const auth = step.p.member === undefined ? d : memberAccount(d, step.p.member);
      if (!auth?.totp || auth.totp.secret !== totp.secret || auth.totp.lastStep !== totp.lastStep)
        throw new HttpError(409, "Sign in again.");
      // A passkey or security key that was removed after the first step doesn't count.
      if (step.p.credentialId && !auth.passkeys?.some(k => k.id === step.p.credentialId)) throw new HttpError(409, "Sign in again.");
      auth.totp.lastStep = used!;
    };
    // Password and code, or a passkey or security key and code: either way a second factor was given.
    const how: Verified = step.p.method === "password" ? "2fa" : "passkey";
    if (step.p.member === undefined) return signedIn(req, res, step.p.revision, finish, how);
    const token = memberSession(step.p.member, finish, clientAddress(req), clientName(req.headers["user-agent"]), step.p.passwordHash, how);
    send(res, 200, { me: sessionView(token) }, [cookie(config.sessionCookie, token, config.sessionMs / 1000), clearPending]);
  },

  // The first visit only: the person who sets Remote up becomes its Owner. Everyone after joins by invitation.
  "POST /api/auth/setup/options": async (req, res) => {
    const body = await jsonBody<{ name: string; username: string; setupCode?: string }>(req);
    const account = load();
    if (account.owner) throw ownerExists();
    requireSetupAccess(req, body.setupCode);
    const details = setupDetails(body);
    const owner: Owner = { id: randomBytes(32).toString("base64url"), userId: newAccountId(), ...details };
    const options = await registrationOptions(req, { id: owner.userId!, username: owner.username, name: owner.name }, [], "passkey");
    send(res, 200, options, [startPending({ kind: "first", revision: account.revision, challenge: options.challenge, owner })]);
  },

  "POST /api/auth/setup/verify": async (req, res) => {
    const { response, passkeyName } = await jsonBody<{ response: RegistrationResponseJSON; passkeyName: string }>(req);
    const p = takePending(req, "first");
    const passkey = await verifyNew(req, response, { ...p, name: passkeyName });
    const account = changeCredentials(p.revision, (d) => {
      if (d.owner) throw ownerExists();
      d.owner = p.owner!;
      d.passkeys = [{ ...passkey, lastUsedAt: passkey.createdAt }]; // creating it is the first sign-in
      d.sessions = {};
      return d;
    });
    clearSetupSecret(setupDir());
    signedIn(req, res, account.revision, undefined, "passkey");
  },

  "POST /api/auth/setup/password": async (req, res) => {
    const body = await jsonBody<{ name: string; username: string; password: string; setupCode?: string }>(req);
    const current = load();
    if (current.owner) throw ownerExists();
    requireSetupAccess(req, body.setupCode);
    const details = setupDetails(body);
    const hash = await hashPassword(checkNewPassword(body.password));
    const account = changeCredentials(current.revision, (d) => {
      if (d.owner) throw ownerExists();
      d.owner = { id: randomBytes(32).toString("base64url"), userId: newAccountId(), ...details };
      d.password = { hash, changedAt: new Date().toISOString() };
      d.sessions = {};
      return d;
    });
    clearSetupSecret(setupDir());
    signedIn(req, res, account.revision, undefined, "password");
  },

  "POST /api/auth/logout": async (req, res) => {
    endSession(cookies(req)[config.sessionCookie], clientAddress(req));
    send(res, 204, undefined, [cookie(config.sessionCookie, "", 0)]);
  },
};

// ---------- signed in only ----------

/** Signing in must stay possible: keep at least one passkey, security key or password. */
function keepsAWayIn(d: AuthData) {
  if (d.passkeys.length === 0 && !d.password) throw new HttpError(409, "This is your last way to sign in. Add a passkey or a password first.");
}

// A stale session must not be able to enroll its own sign-in method or disable the second factor.
function requireRecent(req: IncomingMessage, data = load()) {
  requireStepUp(data, cookies(req)[config.sessionCookie]);
  return data;
}

/**
 * Removing a passkey or the authenticator app weakens how the account confirms itself, and account deletion asks only
 * for what the account has left. So an account with an authenticator app, or without a password, removes either only
 * after confirming with a passkey or a password and code: a password alone can't strip the second factor and then
 * delete the account. Without an authenticator app the password signs in by itself, and can add a passkey to confirm
 * with, so it may also remove one. Otherwise nobody could delete a passkey that stopped working.
 */
function requireProofToWeaken(req: IncomingMessage, auth: AuthData | MemberAccount, d: AuthData) {
  const token = cookies(req)[config.sessionCookie];
  if (auth.totp || !auth.password) return requireStrongStepUp(d, token);
  requireStepUp(d, token);
  if (!d.sessions[hashToken(token!)]?.verifiedWith) throw new HttpError(403, "Confirm it's you to continue.", { reverify: true });
}

/** `started`: this session proved who it is when it began this change, and the browser's prompt or the app's code took a while. */
function changeFactors(req: IncomingMessage, revision: string, change: (auth: AuthData | MemberAccount, d: AuthData) => void, started = false) {
  return changeCredentials(revision, d => {
    if (!started) requireRecent(req, d);
    const token = cookies(req)[config.sessionCookie];
    const { member } = currentAccount(req, d);
    if (pendingApproval(d, token)) throw new HttpError(403, "Waiting for approval.");
    change(member === undefined ? d : accountFor(d, member), d);
    return settings(d, member);
  });
}

/** Recheck the session at write time, after any asynchronous verification. */
function changeAccount<T>(req: IncomingMessage, revision: string, change: (data: AuthData, token: string) => T, signInChange = true): T {
  const token = cookies(req)[config.sessionCookie];
  return changeCredentials(revision, (data) => {
    if (!token || !sessionIsValid(token, data)) throw new HttpError(401, "Sign in again.");
    if (signInChange) requireRecent(req, data);
    return change(data, token);
  });
}

export const protectedRoutes: Routes = {
  "POST /api/auth/reverify/options": async (req, res) => {
    checkStart(signedInPerson(req).person.id);
    await attempt("Passkey", req, () => passkeyOptions(req, res, sessionHash(req)));
  },

  "POST /api/auth/reverify/verify": async (req, res) =>
    attempt("Passkey", req, () => verifyPasskey(req, res, true)),

  "POST /api/auth/reverify/password": async (req, res) => {
    const body = await jsonBody<{ password: string; code: string }>(req);
    await attempt("Password", req, async () => {
      const before = load();
      const { member } = currentAccount(req, before);
      const auth = member === undefined ? before : memberAccount(before, member);
      const password = auth?.password;
      if (!password || typeof body.password !== "string" || !(await verifyPassword(body.password, password.hash))) {
        throw new HttpError(401, "That password isn't right.");
      }
      reverified(req, before.revision, "Password", d => {
        const auth = member === undefined ? d : memberAccount(d, member);
        if (auth?.password?.hash !== password.hash) throw new HttpError(409, "Your password changed. Sign in again.");
        if (!auth?.totp) return;
        const used = verifyCode(auth.totp.secret, body.code, auth.totp.lastStep);
        if (used === null) throw new HttpError(401, "Enter a new code from your authenticator app.");
        auth.totp.lastStep = used;
      }, undefined, auth?.totp ? "2fa" : "password");
    });
    send(res, 204);
  },

  // The Owner's own profile. Members change theirs in members.ts. The username changes in accounts.ts.
  "PATCH /api/profile": async (req, res) => {
    const d0 = load();
    const details = profile(await jsonBody<{ name: string }>(req));
    const owner = changeAccount(req, d0.revision, d => d.owner = { ...d.owner!, ...details }, false);
    send(res, 200, { me: { ...selfView(load(), { id: ownerUserId({ owner }), username: owner.username, name: owner.name }) } });
  },

  "GET /api/auth/settings": async (req, res) => {
    const d = load();
    send(res, 200, settings(d, currentAccount(req, d).member));
  },

  "POST /api/passkeys/options": async (req, res) => {
    const body = await jsonBody<{ kind: string; name: string }>(req);
    const kind = body.kind === "key" ? "key" : "passkey";
    const d = requireRecent(req);
    const { person, member } = currentAccount(req, d);
    const passkeys = member === undefined ? d.passkeys : memberAccount(d, member)?.passkeys ?? [];
    const options = await registrationOptions(req, person, passkeys, kind);
    send(res, 200, options, [startPending({ kind: "add", session: sessionHash(req), revision: d.revision, challenge: options.challenge, credentialKind: kind, name: text(body.name) })]);
  },

  "POST /api/passkeys/verify": async (req, res) => {
    const { response, passkeyName } = await jsonBody<{ response: RegistrationResponseJSON; passkeyName: string }>(req);
    const p = takePending(req, "add");
    if (p.session !== sessionHash(req)) throw new HttpError(403, "This prompt belongs to another session.");
    const passkey = await verifyNew(req, response, { ...p, name: p.name || passkeyName });
    const next = changeFactors(req, p.revision, (auth, d) => {
      if (d.passkeys.some(x => x.id === passkey.id) || d.members?.some(m => m.passkeys?.some(x => x.id === passkey.id)))
        throw new HttpError(409, "That passkey is already added.");
      (auth.passkeys ??= []).push(passkey);
    }, true);
    send(res, 200, next, [clearPending]);
  },

  "PATCH /api/passkeys/:id": async (req, res, { id }) => {
    const { revision } = load();
    const name = text((await jsonBody<{ name: string }>(req)).name);
    if (!name || name.length > 64) throw new HttpError(400, "Enter a name of up to 64 characters.");
    update((d) => {
      requireRevision(d, revision);
      const { member } = currentAccount(req, d);
      const passkeys = member === undefined ? d.passkeys : memberAccount(d, member)?.passkeys;
      const p = passkeys?.find((x) => x.id === id);
      if (!p) throw new HttpError(404, "That passkey doesn't exist any more.");
      p.name = name;
    });
    send(res, 204);
  },

  "DELETE /api/passkeys/:id": async (req, res, { id }) => {
    changeFactors(req, load().revision, (auth, d) => {
      if (!auth.passkeys?.some((p) => p.id === id)) throw new HttpError(404, "That passkey doesn't exist any more.");
      requireProofToWeaken(req, auth, d);
      auth.passkeys = auth.passkeys.filter((p) => p.id !== id);
      if (auth === d) keepsAWayIn(d);
      else if (!auth.passkeys.length && !auth.password)
        throw new HttpError(409, "This is your last way to sign in. Set a password first.");
    });
    send(res, 204);
  },

  "PUT /api/password": async (req, res) => {
    const body = await jsonBody<{ current: string; next: string }>(req);
    const d0 = load();
    const { person, member } = currentAccount(req, d0);
    // Checked before the password: nobody else may use this to guess it.
    if (member !== undefined) throw new HttpError(403, "Only the Owner can change this password.");
    const { password, revision } = d0;
    // The current password is the same proof the dashboard would ask for, unless a code belongs to it.
    const proven = !!password && !d0.totp;
    if (!proven) requireRecent(req, d0);
    if (password) {
      const release = reserve("Password", person.id);
      try {
        if (!(await verifyPassword(typeof body.current === "string" ? body.current : "", password.hash))) {
          countFailure("Password", person.id);
          failedSignIn(d0.owner!.id, person.username, "Password change refused", clientAddress(req));
          throw new HttpError(401, "Your current password isn't right.");
        }
      } finally {
        release();
      }
    }
    const hash = await hashPassword(checkNewPassword(body.next));
    const d = changeAccount(req, revision, (d, token) => {
      endOtherSessions(d, token);
      d.password = { hash, changedAt: new Date().toISOString() };
      return d;
    }, !proven);
    send(res, 200, settings(d));
  },

  "POST /api/totp/setup": async (req, res) => {
    const d = requireRecent(req);
    const { person, member } = currentAccount(req, d);
    const password = member === undefined ? d.password : memberAccount(d, member)?.password;
    const secret = newSecret();
    send(res, 200, { secret: groupSecret(secret), qr: await qrDataUrl(secret, accountLabel(person.username, person.name)) },
      [startPending({ kind: "totp-setup", session: sessionHash(req), revision: d.revision, passwordHash: password?.hash, secret })]);
  },

  "POST /api/totp/verify": async (req, res) => {
    const { code } = await jsonBody<{ code: string }>(req);
    const step = peekPending(req, "totp-setup");
    if (step.p.session !== sessionHash(req)) throw new HttpError(403, "This prompt belongs to another session.");
    const used = verifyCode(step.p.secret!, code);
    if (used === null) step.fail("That code isn't right. Check the time on your phone and try again.");
    step.done();
    const next = changeFactors(req, step.p.revision, auth => {
      if (auth.password?.hash !== step.p.passwordHash) throw new HttpError(409, "Your password changed. Start again.");
      auth.totp = { secret: step.p.secret!, enabledAt: new Date().toISOString(), lastStep: used! };
    }, true);
    send(res, 200, next, [clearPending]);
  },

  "DELETE /api/totp": async (req, res) => {
    const next = changeFactors(req, load().revision, (auth, d) => {
      requireProofToWeaken(req, auth, d);
      if (auth === d) d.totp = null;
      else delete (auth as MemberAccount).totp;
    });
    send(res, 200, next);
  },
};
