// Invitations. The Owner or an Admin copies a link and sends it privately; nothing is ever mailed. The link works for
// ten minutes and once. Whoever opens it chooses a username and sets up a way to sign in (a password, a passkey or a
// security key), then waits for approval. There are no guest links and no access without an account.
//
// An invitation names no devices, or some that its maker manages, with at most what they hold (access.ts). Approval has
// two parts. Letting a new person in is for the server Owner, whoever invited them, or someone who can approve one of the
// devices they were promised; only the Owner lets in an Admin. Each device is approved by someone who could share it now.
import { activity, clientName, clientAddress, failedSignIn } from "./activity.ts";
import { randomBytes } from "node:crypto";
import { openInvite as openSealed, sealInvite } from "./invite-secrets.ts";
import {
  generateRegistrationOptions, verifyRegistrationResponse, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { config } from "./config.ts";
import type { IncomingMessage } from "node:http";
import { HttpError, cookie, cookies, jsonBody, send, text, type Routes, site } from "./http.ts";
import { checkNewPassword, hashPassword, verifyPassword } from "./password.ts";
import { clearPending, startPending, takePending } from "./pending.ts";
import { isUsername, normalizeUsername, USERNAME_HELP } from "./usernames.ts";
import { usernameProblem } from "./accounts.ts";
import {
  active, administrator, hashToken, identity, isAdministrator, load, memberAccount, memberLabel, memberSession, newAccountId, ownerIdentity, ownerUserId, pendingApproval,
  requireStepUp, roleOf, update, type AuthData, type Grant, type MemberRole, type StoredPasskey,
} from "./store.ts";
import { grantFor, grantPermissions, held, isAccess, manages, mayShare, owns } from "./access.ts";
import { removeAccount } from "./lifecycle.ts";
import { ACCOUNT, forget, noted, notify, pending, pendingKeys, resolve } from "./notifications.ts";
import { permissionsBody } from "./permissions.ts";

const invalid = () => new HttpError(403, "That invitation is invalid or expired.");

/** How long an invitation link works. */
export const INVITE_MS = 10 * 60_000;
/** How long a person who used one waits for approval before their account goes. */
const APPROVE_MS = 7 * 86400_000;
/** Wrong PINs an invitation takes before it is revoked. */
export const PIN_TRIES = 3;
const PIN = /^[A-Z0-9]{6}$/;
const pinOf = (value: unknown) => text(value).toUpperCase();

/** The grants one invitation link made: they share its digest until it is claimed. */
const linked = (d: AuthData, digest: string) => d.grants.filter(g => g.digest === digest);

/** The invitation's grants, while its link is still unclaimed and in date. */
function openInvite(d: AuthData, digest: string) {
  const list = linked(d, digest);
  if (!list[0]?.pin || list.some(g => g.accepted || !active(g))) throw invalid();
  return list;
}

/**
 * PIN checks for one invitation run one at a time, in arrival order, so parallel guesses can't overtake the limit and a
 * right PIN sent twice at once waits its turn instead of being refused. Each attempt is counted on disk before its PIN
 * is checked and refunded once it proves right, so a restart in the middle of a check never hands out a free try.
 */
const queues = new Map<string, Promise<unknown>>();
async function inTurn<T>(digest: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(digest) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  queues.set(digest, tail);
  try {
    return await run;
  } finally {
    if (queues.get(digest) === tail) queues.delete(digest);
  }
}

/** How long a second, identical submit of a redeemed invitation gets the same answer instead of an error. */
const REPLAY_MS = 60_000;
/**
 * Invitations just redeemed, by digest, in memory only: the PIN's hash and who redeemed it. A double click on the last
 * step then succeeds once and is answered the same way the second time, without spending anything again.
 */
const redeemed = new Map<string, { pin: string; who: string; until: number }>();
/** The answer to a repeat of a submit that already redeemed the invitation. Nothing was done the second time. */
export const REPEATED = Symbol("repeated");

/**
 * Checks the PIN, then runs `work` while no other check of this invitation can start. `who` names what the request
 * makes or claims (the new username, or the account accepting), so only the same submit is answered as a repeat.
 * `spends` is true when `work` redeems the invitation.
 */
async function withPin<T>(req: IncomingMessage, digest: string, given: unknown, who: string, spends: boolean, work: () => Promise<T>): Promise<T | typeof REPEATED> {
  const pin = pinOf(given);
  const recent = () => {
    const r = redeemed.get(digest);
    if (r && r.until > Date.now()) return r;
    redeemed.delete(digest);
  };
  // A link that doesn't open is refused before it waits in line.
  if (!recent()) openInvite(load(), digest);
  return inTurn(digest, async () => {
    const r = recent();
    if (r) {
      if (r.who === who && PIN.test(pin) && await verifyPassword(digest + pin, r.pin)) return REPEATED;
      throw invalid();
    }
    const owner = load().owner?.id;
    const counted = update(d => {
      const list = openInvite(d, digest);
      const before = list[0]!.pinTries ?? 0;
      if (before >= PIN_TRIES) {
        d.grants = d.grants.filter(g => g.digest !== digest);
        return undefined;
      }
      for (const g of list) g.pinTries = before + 1;
      return { hash: list[0]!.pin!, tries: before + 1 };
    });
    if (!counted) throw new HttpError(403, "Too many wrong PINs. Ask for a new invitation.", { pinTries: PIN_TRIES });
    const right = PIN.test(pin) && await verifyPassword(digest + pin, counted.hash);
    if (!right) {
      const revoked = counted.tries >= PIN_TRIES;
      if (revoked) update(d => { d.grants = d.grants.filter(g => g.digest !== digest); });
      if (owner) failedSignIn(owner, "Invitation", revoked ? "Invitation deleted after wrong PINs" : "Invitation PIN refused", clientAddress(req));
      throw new HttpError(403, revoked ? "Too many wrong PINs. Ask for a new invitation." : "That PIN isn't right.", { pinTries: counted.tries });
    }
    // A right PIN costs nothing.
    update(d => { for (const g of openInvite(d, digest)) g.pinTries = counted.tries - 1; });
    const result = await work();
    if (spends) redeemed.set(digest, { pin: counted.hash, who, until: Date.now() + REPLAY_MS });
    return result;
  });
}

/** A username that is in use, or reserved by an account that just gave it up (accounts.ts), can't open a new account. */
function freeUsername(d: AuthData, username: string) {
  const problem = usernameProblem(d, username);
  if (problem) throw new HttpError(409, problem);
}

function cleanName(value: unknown) {
  const name = text(value);
  if (!name || name.length > 80) throw new HttpError(400, "Enter a name of up to 80 characters.");
  return name;
}

function cleanUsername(value: unknown) {
  const username = normalizeUsername(value);
  if (!isUsername(username)) throw new HttpError(400, USERNAME_HELP);
  return username;
}

type Claimed = { owner: string; deviceIds: string[] };

/** Makes the account, with its permanent id, and claims the invitation in one write. Log the result with logClaim once saved. */
function createAccount(d: AuthData, digest: string, id: string, username: string, name: string, credentials: Pick<NonNullable<AuthData["members"]>[number], "password" | "passkeys">): Claimed {
  freeUsername(d, username);
  // Read before the claim, which takes them off the grants.
  const { role, hours, createdBy } = linked(d, digest)[0] ?? {};
  const claimed = claim(d, digest, id, true);
  // The hours are the account's: they start once the person is let in.
  (d.members ??= []).push({ id, username, name, ...credentials, createdAt: new Date().toISOString(), ...(role === "Admin" ? { role } : {}),
    waiting: { until: Date.now() + APPROVE_MS, ...(hours ? { hours } : {}), ...(createdBy ? { createdBy } : {}) } });
  return claimed;
}

// Registration. The same three ways to sign in as everywhere else; all of them end in a session that waits for approval.
export const loginRoutes: Routes = {
  // What the invitation page asks for. Only the link's holder can ask, and nothing is spent.
  "POST /api/invitations/preview": async (req, res) => {
    const digest = hashToken(text((await jsonBody<{ token: string }>(req)).token));
    const first = openInvite(load(), digest)[0]!;
    send(res, 200, { pin: true, pinTries: first.pinTries ?? 0 });
  },
  // A new account with a password. The person chooses their username; the invitation is spent as the account is made.
  "POST /api/member/register": async (req, res) => {
    const body = await jsonBody<{ token: string; pin: string; name: string; username: string; password: string }>(req);
    const digest = hashToken(text(body.token));
    const name = cleanName(body.name);
    const username = cleanUsername(body.username);
    const password = checkNewPassword(body.password);
    const ip = clientAddress(req);
    const id = newAccountId();
    // The PIN comes first: without it, nobody learns whether a username is taken.
    const done = await withPin(req, digest, body.pin, "new " + username, true, async () => {
      freeUsername(load(), username);
      const hash = await hashPassword(password);
      let claimed: Claimed | undefined;
      const token = memberSession(id, d => {
        claimed = createAccount(d, digest, id, username, name, { password: { hash, changedAt: new Date().toISOString() } });
      }, ip, clientName(req.headers["user-agent"]), undefined, "password");
      logClaim(claimed!, username, ip, id);
      return token;
    });
    // A repeat of the same submit: the first answer already signed this browser in.
    if (done === REPEATED) return send(res, 200, { pendingApproval: true });
    send(res, 200, { pendingApproval: true }, [cookie(config.sessionCookie, done, config.sessionMs / 1000)]);
  },
  // A new account with a passkey or a security key: step 1, the browser's prompt. The PIN is checked here, so a wrong
  // one is refused before anything is asked of the authenticator.
  "POST /api/member/register/options": async (req, res) => {
    const body = await jsonBody<{ token: string; pin: string; name: string; username: string; kind: string }>(req);
    const digest = hashToken(text(body.token));
    const name = cleanName(body.name);
    const username = cleanUsername(body.username);
    const kind = body.kind === "key" ? "key" : "passkey";
    const options = await withPin(req, digest, body.pin, "new " + username, false, async () => {
      const d = load();
      freeUsername(d, username);
      // The account's permanent id is made now, so the passkey's user handle is the id it will keep.
      const id = newAccountId();
      const options = await generateRegistrationOptions({
        rpName: config.rpName,
        rpID: site(req).rpID,
        userID: Buffer.from(id, "base64url"),
        userName: username,
        userDisplayName: name,
        attestationType: "none",
        // Passkeys are discoverable and usually built in or synced. Security keys are separate hardware.
        authenticatorSelection: kind === "key"
          ? { authenticatorAttachment: "cross-platform", residentKey: "discouraged", userVerification: "required" }
          : { residentKey: "required", userVerification: "required" },
        preferredAuthenticatorType: kind === "key" ? "securityKey" : undefined,
        timeout: config.ceremonyMs,
      });
      return { options, revision: d.revision, id };
    });
    if (options === REPEATED) throw invalid();
    send(res, 200, options.options, [startPending({ kind: "register", revision: options.revision, challenge: options.options.challenge, credentialKind: kind, name,
      username, digest, userId: options.id })]);
  },
  // Step 2: the authenticator's answer makes the account, spends the invitation and signs the person in to wait.
  "POST /api/member/register/verify": async (req, res) => {
    const { response, passkeyName } = await jsonBody<{ response: RegistrationResponseJSON; passkeyName: string }>(req);
    const p = takePending(req, "register");
    const kind = p.credentialKind ?? "passkey";
    let result;
    try {
      result = await verifyRegistrationResponse({ response: response!, expectedChallenge: p.challenge!, expectedOrigin: site(req).origin, expectedRPID: site(req).rpID, requireUserVerification: true });
    } catch {
      throw new HttpError(400, "Remote couldn't save that passkey.");
    }
    if (!result.verified) throw new HttpError(400, "Remote couldn't save that passkey.");
    const { credential, credentialBackedUp } = result.registrationInfo;
    const given = text(passkeyName);
    const passkey: StoredPasskey = {
      id: credential.id,
      name: given && given.length <= 64 ? given : kind === "key" ? "Security key" : "Passkey",
      kind: kind === "key" ? "key" : credentialBackedUp ? "manager" : credential.transports?.includes("hybrid") ? "phone" : "pc",
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports,
      createdAt: new Date().toISOString(),
    };
    const username = p.username!;
    const id = p.userId!;
    const ip = clientAddress(req);
    let claimed: Claimed | undefined;
    const token = memberSession(id, d => {
      if (d.passkeys.some(x => x.id === passkey.id) || d.members?.some(m => m.passkeys?.some(x => x.id === passkey.id)))
        throw new HttpError(409, "That passkey is already added.");
      claimed = createAccount(d, p.digest!, id, username, p.name!, { passkeys: [{ ...passkey, lastUsedAt: passkey.createdAt }] });
    }, ip, clientName(req.headers["user-agent"]), undefined, "passkey");
    logClaim(claimed!, username, ip, id);
    send(res, 200, { pendingApproval: true }, [cookie(config.sessionCookie, token, config.sessionMs / 1000), clearPending]);
  },
};

/** Starts approved access. It ends no later than that of whoever approved it (`until`), as with any share. */
function activate(grant: Grant, until: number) {
  grant.accepted = true;
  delete grant.pendingApproval;
  if (grant.hours) grant.expiresAt = Date.now() + grant.hours * 3600_000;
  delete grant.hours;
  if ((grant.expiresAt ?? Infinity) > until) grant.expiresAt = until;
}

/**
 * Claims an invitation, every device it names, inside an update. Log the result with logClaim once the update is
 * saved. The link is spent either way: the account that claims it gets the access once it is approved.
 */
function claim(d: AuthData, digest: string, userId: string, fresh = false): Claimed {
  const list = linked(d, digest);
  if (!d.owner || !userId || ownerUserId(d) === userId || !list.length || list.some(g => g.accepted || !active(g))) throw invalid();
  // Devices removed since, and devices the account already owns or has access to, drop out.
  const usable = list.filter(g => d.devices.some(device => device.id === g.deviceId) && !grantFor(d, userId, g.deviceId) && !owns(d, userId, g.deviceId));
  // An account needs no device. Someone who has one already gets nothing from an invitation without any.
  if (!usable.length && !fresh) throw invalid();
  d.grants = d.grants.filter(g => g.digest !== digest || usable.includes(g));
  // A second request for the same device replaces the first.
  d.grants = d.grants.filter(g => g.userId !== userId || g.accepted || !usable.some(u => u.deviceId === g.deviceId));
  for (const g of usable) {
    g.userId = userId;
    // Consume the link now. Granted hours start only after approval.
    g.pendingApproval = true;
    g.inviteUntil = Date.now() + APPROVE_MS;
    if (fresh) delete g.hours;
    delete g.digest;
    delete g.pin;
    delete g.pinBound;
    delete g.pinTries;
    delete g.sealed;
  }
  return { owner: d.owner.id, deviceIds: usable.map(g => g.deviceId) };
}

function logClaim(c: Claimed, username: string, ip: string, id: string) {
  for (const deviceId of c.deviceIds.length ? c.deviceIds : [""]) activity(c.owner, username, "Invite", "Requested approval", username, deviceId, ip, id);
}

/** The device requests of this account that `actor` may approve now: devices they manage, with at most what they hold. */
function approvable(d: AuthData, actor: string, accountId: string) {
  return d.grants.filter(g => g.userId === accountId && g.pendingApproval && active(g) && mayShare(d, actor, g.deviceId, g.access, grantPermissions(g)));
}

/** Whether `actor` may let this waiting person in. */
function mayAdmit(d: AuthData, actor: string, accountId: string) {
  if (actor === ownerUserId(d)) return true;
  if (!isAdministrator(d, actor) || roleOf(d, accountId) === "Admin") return false;
  return memberAccount(d, accountId)?.waiting?.createdBy === actor || approvable(d, actor, accountId).length > 0;
}

/** Whether `actor` has something to approve for this account now. */
export function mayApprove(d: AuthData, actor: string, accountId: string) {
  return memberAccount(d, accountId)?.waiting ? mayAdmit(d, actor, accountId) : approvable(d, actor, accountId).length > 0;
}

/** The accounts with something waiting for approval: new people, and people given another device. */
export function waitingAccounts(d: AuthData) {
  const asked = new Set(d.grants.filter(g => g.userId && g.pendingApproval && active(g)).map(g => g.userId));
  return (d.members ?? []).filter(m => m.waiting || asked.has(m.id));
}

/**
 * Keeps the bell in step with who waits for approval: whoever can approve an account has one item about it, and it ends
 * when they no longer can or nothing waits. Also drops the lists of accounts that are gone. Runs after every change.
 */
export function syncApprovals(d: AuthData) {
  if (!d.owner) return;
  const people = [ownerUserId(d), ...(d.members ?? []).map(m => m.id)];
  for (const member of noted()) if (!people.includes(member)) forget(member);
  for (const key of pendingKeys(ACCOUNT)) settle(d, key.slice(ACCOUNT.length), "expired");
  // A list holds 50 items: the first ones waiting get theirs, the rest as those are answered.
  for (const account of waitingAccounts(d).slice(0, 20)) {
    const key = ACCOUNT + account.id;
    for (const member of people) {
      if (member === account.id || !mayApprove(d, member, account.id) || pending(key, member)) continue;
      const names = approvable(d, member, account.id).map(g => d.devices.find(x => x.id === g.deviceId)?.name).filter(Boolean);
      notify([member], { kind: "approval", key, ref: account.id, state: "pending",
        title: `${memberLabel(d, account.id)} is waiting for approval`, body: names.length ? `Asks for ${names.join(", ").slice(0, 200)}` : undefined });
    }
  }
}

/** Ends the items about an account for everyone who has nothing left to approve for it. */
const settle = (d: AuthData, accountId: string, state: "completed" | "denied" | "expired", by?: string) =>
  resolve(ACCOUNT + accountId, state, by, member => !mayApprove(d, member, accountId));

/**
 * The account and requests a decision is about. The id is one request's (a grant), or an account's for everything it
 * waits for. The account is named again in the body, so a page that is out of date never decides about someone else.
 */
function request(d: AuthData, req: IncomingMessage, id: string | undefined, accountId: string) {
  const token = cookies(req)[config.sessionCookie];
  const who = identity(token, d);
  if (!d.owner || !who || pendingApproval(d, token)) throw invalid();
  const one = d.grants.find(g => g.id === id && g.userId && g.pendingApproval && active(g));
  const account = memberAccount(d, one?.userId ?? id ?? "");
  if (!account || account.id !== accountId || account.id === who.id || (!one && account.id !== id)) throw invalid();
  if (account.waiting && account.role === "Admin" && who.id !== ownerUserId(d)) throw new HttpError(403, "Only the Owner can approve an Admin.");
  const mine = approvable(d, who.id, account.id);
  if (!mayApprove(d, who.id, account.id) || (one && !mine.includes(one))) throw invalid();
  return { owner: d.owner, token, who, account, grants: one ? [one] : mine, all: !one, label: memberLabel(d, account.id) };
}

/** Approve and decline, for whoever manages the device or may let the person in. Both record who decided. */
export const approvalRoutes: Routes = {
  "POST /api/invitations/:id/approve": async (req, res, params) => {
    const accountId = text((await jsonBody<{ userId: string }>(req)).userId);
    const done = update(d => {
      const r = request(d, req, params.id, accountId);
      requireStepUp(d, r.token);
      const { waiting } = r.account;
      if (waiting) {
        delete r.account.waiting;
        if (waiting.hours) r.account.expiresAt = Date.now() + waiting.hours * 3600_000;
      }
      for (const g of r.grants) activate(g, held(d, r.who.id, g.deviceId)!.until);
      return { ...r, devices: r.grants.map(g => g.deviceId) };
    });
    for (const deviceId of done.devices.length ? done.devices : [""]) activity(done.owner.id, done.who.name, "User", "Access approved", done.label, deviceId, clientAddress(req), accountId);
    settle(load(), accountId, "completed", done.who.name);
    send(res, 204);
  },
  // Declining needs no fresh confirmation: it only takes away. A new person's account goes with the last thing they
  // waited for. Someone with an account keeps it.
  "POST /api/grants/:id/decline": async (req, res, params) => {
    const accountId = text((await jsonBody<{ userId: string }>(req)).userId);
    const done = update(d => {
      const r = request(d, req, params.id, accountId);
      const devices = r.grants.map(g => g.deviceId);
      d.grants = d.grants.filter(g => !r.grants.includes(g));
      const gone = !!r.account.waiting && (r.all || !d.grants.some(g => g.userId === accountId));
      if (gone) removeAccount(d, accountId);
      return { ...r, gone, devices };
    });
    for (const deviceId of done.devices.length ? done.devices : [""]) activity(done.owner.id, done.who.name, "User", "Access declined", done.label, deviceId, clientAddress(req), accountId);
    settle(load(), accountId, "denied", done.who.name);
    send(res, 204);
  },
};

export const acceptRoutes: Routes = {
  // A signed-in User who is given another invitation claims it here. Admin invitations make new accounts instead.
  "POST /api/invitations/accept": async (req, res) => {
    const body = await jsonBody<{ token: string; pin: string }>(req);
    const digest = hashToken(text(body.token));
    const d0 = load();
    const person = identity(cookies(req)[config.sessionCookie], d0);
    if (!person || person.id === ownerUserId(d0)) throw invalid();
    if (linked(d0, digest)[0]?.role === "Admin") throw invalid();
    // A repeat of the same accept is answered the same way: the first already claimed it.
    await withPin(req, digest, body.pin, "account " + person.id, true, async () => {
      let username = "", id = "";
      const claimed = update(d => {
        const account = identity(cookies(req)[config.sessionCookie], d);
        if (!account || account.id === ownerUserId(d) || account.id !== person.id) throw invalid();
        username = account.username;
        id = account.id;
        return claim(d, digest, account.id);
      });
      logClaim(claimed, username, clientAddress(req), id);
    });
    send(res, 200, { pendingApproval: true });
  },
};

export const inviteRoutes: Routes = {
  "POST /api/invitations": async (req, res) => {
    const body = await jsonBody<{ deviceIds: string[]; access: unknown; permissions?: unknown; hours: number; delivery: string; role?: string; pin: string }>(req);
    const { access, hours, delivery } = body;
    const role: MemberRole = body.role === "Admin" ? "Admin" : "User";
    if (body.role !== undefined && body.role !== "Admin" && body.role !== "User") throw new HttpError(400, "Choose Admin or User.");
    if (!isAccess(access) || delivery !== "copy" || (hours !== undefined && (!Number.isInteger(hours) || hours < 1 || hours > 8760)))
      throw new HttpError(400, "Choose access and enter valid hours.");
    if (access === "full" && role === "User") throw new HttpError(400, "Administrative access is for Admins.");
    const given = permissionsBody(body.permissions);
    // None is fine: the person gets an account, and devices later.
    const ids = [...new Set((Array.isArray(body.deviceIds) ? body.deviceIds : [undefined]).map(text))];
    if (ids.length > 500 || ids.some(id => !id)) throw new HttpError(400, "Choose devices, or none.");
    if (body.pin !== undefined) throw new HttpError(400, "Remote generates the PIN.");
    if (!administrator(load(), cookies(req)[config.sessionCookie])) throw invalid();
    const pin = randomBytes(3).toString("hex").toUpperCase();
    const token = randomBytes(32).toString("base64url");
    const invite = randomBytes(16).toString("hex");
    const now = Date.now();
    const digest = hashToken(token);
    const pinHash = await hashPassword(digest + pin);
    // Sealed so the maker can copy the link and PIN again from Users. Without a key, the invite still works, once copied here.
    const sealed = sealInvite(digest, { token, pin });
    // File transfers and the terminal need Control: View only never carries them.
    const permissions = grantPermissions({ access, permissions: given });
    const { owner, actor, grants } = update(d => {
      const session = cookies(req)[config.sessionCookie];
      const who = administrator(d, session);
      if (!d.owner || !who) throw invalid();
      // Only the Owner invites an Admin.
      if (role === "Admin" && !ownerIdentity(d, session)) throw new HttpError(403, "Only the Owner can invite an Admin.");
      requireStepUp(d, session);
      if (ids.some(id => !manages(d, who.id, id))) throw new HttpError(403, "You can only share devices you manage.");
      if (ids.some(id => !mayShare(d, who.id, id, access, permissions))) throw new HttpError(403, "You can't give more access than you have.");
      const grants: Grant[] = (ids.length ? ids : [""]).map(deviceId => ({
        id: randomBytes(16).toString("hex"), deviceId, userId: "", access, invite,
        digest, inviteUntil: now + INVITE_MS, role,
        expiresAt: null, hours, pin: pinHash, pinTries: 0, pinBound: true, createdBy: who.id, createdAt: now,
        ...(sealed ? { sealed } : {}),
        permissions: { ...permissions },
      }));
      d.grants.push(...grants);
      return { owner: d.owner, actor: who, grants };
    });
    for (const grant of grants) activity(owner.id, actor.name, "Invite", `${role} invitation created`, "Link", grant.deviceId, clientAddress(req), actor.id);
    const url = config.origin + "/invitation#" + token;
    send(res, 201, { url, pin, expiresAt: new Date(now + INVITE_MS).toISOString() });
  },
  "DELETE /api/invitations/:id": async (req, res, params) => {
    const revoked = update(d => {
      const token = cookies(req)[config.sessionCookie];
      const who = administrator(d, token);
      if (!d.owner || !who) throw invalid();
      // A grant's id (older pages) or the invitation's id (the Invitations list).
      const grant = d.grants.find(g => g.id === params.id) ?? d.grants.find(g => g.invite === params.id && g.digest && !g.userId);
      if (!grant) throw new HttpError(404, "Invitation not found.");
      // Once claimed, deletion must go through the typed confirmation and strong step-up in accounts.ts.
      if (grant.userId || !grant.digest) throw new HttpError(409, "Use Delete account for a claimed invitation.");
      if (grant.role === "Admin" && !ownerIdentity(d, token)) throw new HttpError(403, "Only the Owner can cancel an Admin invitation.");
      if (!mayHandle(d, who.id, grant)) throw new HttpError(404, "Invitation not found.");
      d.grants = d.grants.filter(g => g.digest !== grant.digest);
      return { owner: d.owner, who, grant };
    });
    activity(revoked.owner.id, revoked.who.name, "User", "Invitation cancelled", "Unclaimed link", revoked.grant.deviceId, clientAddress(req), revoked.who.id);
    send(res, 204);
  },
  // Invitations still waiting to be used: the Owner sees every one, an Admin only their own. No token or PIN is listed.
  "GET /api/invitations": async (req, res) => {
    const d = load();
    const who = administrator(d, cookies(req)[config.sessionCookie]);
    if (!d.owner || !who) throw new HttpError(404, "Not found.");
    res.setHeader("Cache-Control", "no-store");
    send(res, 200, { invitations: outstanding(d, who.id) });
  },
  // The link or the PIN of one invitation, for its maker or the Owner, after a recent confirmation. Never logged.
  "POST /api/invitations/:id/copy": async (req, res, params) => {
    const what = (await jsonBody<{ what: string }>(req)).what;
    if (what !== "link" && what !== "pin") throw new HttpError(400, "Choose the link or the PIN.");
    const d = load();
    const token = cookies(req)[config.sessionCookie];
    const who = administrator(d, token);
    if (!d.owner || !who) throw new HttpError(404, "Not found.");
    const list = d.grants.filter(g => g.invite === params.id && g.digest && !g.userId && active(g));
    if (!list[0] || !mayHandle(d, who.id, list[0])) throw new HttpError(404, "Invitation not found.");
    requireStepUp(d, token);
    const secret = openSealed(list[0].digest!, list[0].sealed);
    if (!secret) throw new HttpError(409, "This invitation can't be copied again. Delete it and create a new one.");
    res.setHeader("Cache-Control", "no-store");
    send(res, 200, what === "link" ? { url: config.origin + "/invitation#" + secret.token } : { pin: secret.pin });
    activity(d.owner.id, who.name, "Invite", what === "link" ? "Invitation link copied" : "Invitation PIN copied", "Link", list[0].deviceId, clientAddress(req), who.id);
  },
};

/** The Owner handles every invitation, an Admin only the ones they made. */
function mayHandle(d: AuthData, id: string, g: Grant) {
  return id === ownerUserId(d) || (!!g.createdBy && g.createdBy === id);
}

/** A person's name for the Invitations list. */
function nameOf(d: AuthData, id: string | undefined) {
  if (!id) return "";
  if (id === ownerUserId(d)) return d.owner?.name || d.owner?.username || "";
  const account = memberAccount(d, id);
  return account?.name || account?.username || "";
}

/** Unclaimed invitations this account may see, one row each, soonest to expire first. */
function outstanding(d: AuthData, viewer: string) {
  const groups = new Map<string, Grant[]>();
  for (const g of d.grants) {
    if (!g.digest || g.userId || !active(g) || !mayHandle(d, viewer, g)) continue;
    const key = g.invite ?? g.id;
    groups.set(key, [...groups.get(key) ?? [], g]);
  }
  return [...groups.entries()].map(([id, list]) => {
    const first = list[0]!;
    return {
      id, role: first.role ?? "User",
      createdBy: { id: first.createdBy ?? "", name: nameOf(d, first.createdBy), you: first.createdBy === viewer },
      createdAt: first.createdAt ? new Date(first.createdAt).toISOString() : undefined,
      expiresAt: new Date(first.inviteUntil).toISOString(),
      devices: list.map(g => d.devices.find(x => x.id === g.deviceId)?.name).filter((n): n is string => !!n),
      pinTries: first.pinTries ?? 0,
      copyable: !!first.sealed,
    };
  }).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}
