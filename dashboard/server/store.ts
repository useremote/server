import { activity } from "./activity.ts";
// The owner, the other accounts, their sign-in methods and active sessions, in one JSON file (mode 600).
// Passwords are stored as scrypt hashes and session tokens as SHA-256 hashes. The authenticator
// secret is stored as it is, so keep the file private.
// The file is read on every call so `npm run reset-passkeys` can change it while the server runs.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname } from "node:path";
import { HttpError } from "./http.ts";
import { config } from "./config.ts";
import type { WakeInfo } from "@remote/shared/wake";
import type { Channel } from "@remote/shared/releases";
import { alive, AUTH_SCHEMA } from "./data-dir.ts";
import { replacePrivateFile } from "./private-files.ts";
import { dropDeadInvites } from "./access.ts";
import { keptPreferences, keptServer } from "./stored-settings.ts";

export interface Owner {
  /**
   * The server's own id, base64url. It keys the activity journal and stays with the server when ownership moves to
   * another account (ownership.ts). It is not an account id: see `userId`.
   */
  id: string;
  /**
   * The Owner account's permanent id (schema 4), a random string made once. Everything that belongs to a person, such as
   * sessions, history and ownership, is keyed by it, never by the username. Ownership transfer swaps it with the new
   * Owner's. Absent only in files from before schema 4 (and tests), where `id` stands for it: use ownerUserId.
   */
  userId?: string;
  name: string;
  /** Lowercase. Unique across the owner and every member, and across the usernames still reserved (see usernames.ts). */
  username: string;
  /** Usernames this account had before, newest last. Each is reserved for RESERVED_DAYS after it was given up. */
  oldUsernames?: OldUsername[];
}

/** A username an account gave up, and when. Kept so nobody else can take it right away and pass as that person. */
export interface OldUsername { username: string; changedAt: number }

/** Who a session belongs to. `id` is the account's permanent id, never derived from the username. */
export type Person = { id: string; username: string; name: string };

export interface StoredPasskey {
  /** Credential ID, base64url. */
  id: string;
  /** Shown on Account > Authentication, e.g. "Passkey 12-12-2026 14:05". */
  name: string;
  /** "key" is a security key; the others are passkeys. */
  kind: "pc" | "phone" | "manager" | "key";
  /** COSE public key, base64url. */
  publicKey: string;
  counter: number;
  transports?: string[];
  createdAt: string;
  lastUsedAt?: string;
}

/** There is exactly one Owner (AuthData.owner). Everyone else is an Admin or a User. */
export type MemberRole = "Admin" | "User";
export type Role = "Owner" | MemberRole;

export type Access = "full" | "user" | "view";
export interface PairedDevice {
  identityChangedAt?: number;
  organization?: { group: string; notes: string; notify: boolean };
  id: string;
  /** SHA-256 of the credential issued to this device at pairing. Removing the device revokes it. */
  credentialHash?: string;
  /** Pairings made before per-device credentials. They cannot connect and must be paired again. */
  fingerprint?: string;
  name: string;
  type: string;
  settings: Record<string, unknown>;
  /** Network details for Wake-on-LAN, as the computer last reported them (server/wake.ts). Owner-only. */
  wake?: WakeInfo;
  /** This server's secret and the installed helper's public key (hex), once its owner entered the helper's code (server/uac.ts). Never sent anywhere. */
  uac?: { secret: string; helper: string };
  /** The account that paired it (whoever issued the pairing code), or that its owner handed it to. See access.ts. */
  ownerId: string;
  /** A temporary pairing: when the device is removed and its credential revoked (ms). Absent: permanent. */
  expiresAt?: number;
}
/**
 * One account's access to one device, given by someone who manages it (access.ts). An unclaimed invitation is one or
 * more grants with no account yet that share a digest; one to no device has a single grant with an empty deviceId.
 */
export interface Grant {
  id: string;
  /** The id of the account this access belongs to (schema 4). Empty on an invitation nobody has claimed yet. */
  userId: string;
  deviceId: string;
  access: Access;
  /** When access to the device ends, or null. The account may end sooner (MemberAccount.expiresAt). */
  expiresAt: number | null;
  /** How long an unclaimed invitation link works, then how long the Owner has to approve a claimed one. */
  inviteUntil: number;
  digest?: string;
  accepted?: boolean;
  pendingApproval?: boolean;
  /** Hours of access that start when it is approved. */
  hours?: number;
  /** Grants made by one invitation share it: one link for several devices, claimed and spent together (invites.ts). */
  invite?: string;
  /** scrypt hash of the invitation's PIN, kept on each grant of the invitation until it is claimed. */
  pin?: string;
  /** The server generated and hashed the PIN together with this invitation digest. */
  pinBound?: true;
  /** Confirmed wrong PINs. The invitation is revoked at the limit. */
  pinTries?: number;
  /** The role the invitation gives the account that claims it. */
  role?: MemberRole;
  /**
   * The account id of whoever made the invitation: the Owner or an Admin. An unclaimed invitation is revoked as soon as
   * its maker can no longer invite (dropDeadInvites). Links from before this was recorded are dropped.
   */
  createdBy?: string;
  /** When the invitation was made. */
  createdAt?: number;
  /** The link token and PIN, sealed with AES-256-GCM (invite-secrets.ts), so the maker can copy them again. Unclaimed only. */
  sealed?: string;
  /** The person's extra permissions (access.ts). New grants are saved with every switch set; see normalizeElevated. */
  permissions?: { clipboard?: boolean; files?: boolean; elevated?: boolean; terminal?: boolean };
}

/** An invited person's own sign-in, created when they accept an invitation. Their grants are found by `id`. */
export interface MemberAccount {
  /** Permanent and unique: a random string made once, when the account is created. Never changes, and is never reused. */
  id: string;
  /** Lowercase. Unique among members and never the owner's. Can be changed (accounts.ts); `id` can't. */
  username: string;
  /** Usernames this account had before, newest last. Each is reserved for RESERVED_DAYS after it was given up. */
  oldUsernames?: OldUsername[];
  name: string;
  /** scrypt hash (password.ts). */
  password?: { hash: string; changedAt: string };
  createdAt: string;
  /** Admin, or User when missing. */
  role?: MemberRole;
  /** When the account ends (ms). It is then removed with the devices it owns (lifecycle.ts). Absent: it doesn't end. */
  expiresAt?: number;
  /**
   * Set while the person waits to be let in: until when, the hours their account lasts once approved, and who invited
   * them. They can sign in and see that they wait, and nothing else.
   */
  waiting?: { until: number; hours?: number; createdBy?: string };
  passkeys?: StoredPasskey[];
  totp?: NonNullable<AuthData["totp"]>;
  preferences?: Record<string, unknown>;
}

export interface AuthData {
  devices: PairedDevice[];
  /** Revocation-only keys, indexed by hashed device ID, let an unpaired host retry a lost confirmation. */
  deviceRevocations?: Record<string, string>;
  /** Who owned each removed device, by device id, so its history stays with them (activity.ts). */
  removedDevices?: Record<string, string>;
  grants: Grant[];
  /** Invited people's accounts. */
  members?: MemberAccount[];
  server: Record<string, unknown>;
  /** Changes on credential edits and recovery, including resets by the CLI. */
  revision: string;
  owner: Owner | null;
  /** Passkeys and security keys. */
  passkeys: StoredPasskey[];
  password: { hash: string; changedAt: string } | null;
  /** Authenticator app, asked for after the first sign-in method. lastStep stops a code being used twice. */
  totp: { secret: string; enabledAt: string; lastStep: number } | null;
  /**
   * By token hash. `member` is a member's account id; an Owner's session has none. `verifiedWith` is how the person last
   * proved who they are at `verifiedAt`: a passkey or security key, a password with an authenticator code ("2fa"), or a
   * password alone. Handing over ownership needs one of the first two (requireStrongStepUp). Deleting an account asks for
   * what the person has set up (requireDeletionStepUp).
   */
  sessions: Record<string, { createdAt: number; verifiedAt?: number; verifiedWith?: Verified; expiresAt: number; client?: string; member?: string }>;
  /**
   * Elevated keys are opt-in for members, like file transfers. Files written before that have no marker: their
   * grants are given `elevated: true` once, when loaded, so existing members keep what they had. Grants without a
   * value in a marked file are given `elevated: false` (normalizeElevated).
   */
  elevatedOptIn?: true;
  /** The data schema that wrote the file (data-dir.ts checks and migrates it at startup). */
  schema?: number;
  /** The release channel the owner follows (update.ts). Unset: REMOTE_UPDATE_CHANNEL, then the build's own. */
  updateChannel?: Channel;
  /** Makes the stand-in passkey ids that sign-in offers for names without one (standInCredential in auth.ts). */
  standInKey?: string;
  ownerPreferences?: Record<string, unknown>;
  /** The Owner's server policies. Missing values mean the default. */
  policies?: { adminsAddDevices?: boolean };
  /** Privacy and approval of each device, by device id (permissions.ts). */
  devicePolicies?: Record<string, { requireApproval?: boolean; privacy?: { clipboard?: boolean; files?: boolean; audio?: boolean; elevated?: boolean } }>;
}

/** How someone proved who they are: a passkey or security key, a password with an authenticator code, or a password alone. */
export type Verified = "passkey" | "2fa" | "password";

const empty = (): AuthData => ({ devices: [], grants: [], server: {}, revision: "", owner: null, passkeys: [], password: null, totp: null, sessions: {}, elevatedOptIn: true, schema: AUTH_SCHEMA });

/**
 * Every grant gets an explicit `elevated` value, so builds that read a missing value differently agree (A-1: dashboards
 * from before the marker read missing as on). Without the marker, a missing value meant on, and the grant keeps it.
 * With the marker, a missing value means off, and is written as false. Explicit values are never changed. Runs on
 * every load; the next save persists the result.
 */
export function normalizeElevated(data: Partial<AuthData>) {
  const legacy = data.elevatedOptIn !== true;
  for (const grant of data.grants ?? []) {
    const g = grant as Grant & { permissions?: Record<string, unknown> };
    if (typeof g.permissions?.elevated !== "boolean") g.permissions = { ...g.permissions, elevated: legacy };
  }
  data.elevatedOptIn = true;
}

const newToken = () => randomBytes(32).toString("base64url");

/** A new permanent account id: random, made once. 128 bits, so two never match. */
export const newAccountId = () => randomBytes(16).toString("base64url");

/** The Owner account's permanent id. */
export const ownerUserId = (d: Pick<AuthData, "owner">) => d.owner ? d.owner.userId ?? d.owner.id : "";
export const hashToken = (token: string) => createHash("sha256").update(token).digest("base64url");

// Streams revalidate several times a second. Parse the file again only when it changes,
// including writes by the reset CLI, and hand out copies so callers can mutate them.
let cached: { key: string; data: AuthData } | undefined;

/**
 * Changes whenever the account file does: what load() caches its copy by. Cheap (no read, no copy), for callers that
 * keep what they derived from load() until the file changes. Empty when there is no file or it can't be read.
 */
export function authStamp(): string {
  try {
    const stat = statSync(config.authFile);
    return `${config.authFile}:${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch { return ""; }
}

export function load(): AuthData {
  try {
    const stat = statSync(config.authFile);
    const key = `${config.authFile}:${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    if (cached?.key !== key) {
      const data = JSON.parse(readFileSync(config.authFile, "utf8")) as Partial<AuthData>;
      const storedChannel: unknown = data.updateChannel;
      if (storedChannel === "beta" || storedChannel === "experimental") data.updateChannel = "dev";
      normalizeElevated(data);
      // Unclaimed legacy links have no server-generated, invite-bound PIN.
      data.grants = (data.grants ?? []).filter(g => !g.digest || g.pinBound === true);
      // Administrative access is for the Owner and Admins. Whatever the file says, a User has Control at most.
      const admins = new Set(data.members?.filter(m => m.role === "Admin").map(m => m.id));
      if (data.owner) admins.add(ownerUserId({ owner: data.owner }));
      for (const g of data.grants) {
        if (g.userId ? admins.has(g.userId) : g.role === "Admin") continue;
        if (g.access === "full") g.access = "user";
        if (g.permissions) g.permissions.elevated = false;
      }
      // Settings no page offers any more.
      if (data.server) data.server = keptServer(data.server);
      if (data.ownerPreferences) data.ownerPreferences = keptPreferences(data.ownerPreferences);
      for (const m of data.members ?? []) if (m.preferences) m.preferences = keptPreferences(m.preferences);
      // Single sign-on was removed. Drop its saved client secret.
      delete (data as { sso?: unknown }).sso;
      // Temporary remote support was removed, and with it the Help others permission.
      for (const m of data.members ?? []) delete (m as { helpOthers?: unknown }).helpOthers;
      // Existing files predate revisions. Keep their sessions valid until an edit.
      cached = { key, data: { ...empty(), ...data, revision: data.revision ?? data.owner?.id ?? "" } };
    }
    return dropDeadInvites(structuredClone(cached.data));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw e;
  }
}

function save(data: AuthData) {
  data.schema = AUTH_SCHEMA;
  const now = Date.now();
  for (const [hash, s] of Object.entries(data.sessions)) if (s.expiresAt <= now) delete data.sessions[hash];
  // On disk before it replaces the last one, so a power cut leaves one or the other, whole.
  replacePrivateFile(config.authFile, JSON.stringify(data, null, 2));
  cached = undefined;
}

/** Whether this process is inside update(). */
let writing = false;
/** A lock that doesn't say whose it is (written by an older Remote) counts as left behind after this long. A write takes milliseconds. */
const NAMELESS_MS = 10 * 60_000;

/**
 * Whether the write lock was left by a process that stopped in the middle of a write. Only what can't be alive counts:
 * a process id that isn't running on this computer, this process's own id while it isn't writing (ids start over in a
 * container), or a lock from before the computer started. Never one from another computer.
 */
function abandoned(lock: string): boolean {
  let since: number, holder: { pid?: unknown; host?: unknown } = {};
  try {
    since = statSync(lock).mtimeMs;
    holder = JSON.parse(readFileSync(lock, "utf8")) ?? {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    since ??= Date.now();
  }
  if (typeof holder.pid !== "number") return Date.now() - since > NAMELESS_MS;
  if (holder.host !== hostname()) return false;
  if (holder.pid === process.pid) return !writing;
  return !alive(holder.pid) || since < Date.now() - uptime() * 1000 - 60_000;
}

/** Creates a lock file with this process in it. False when there is one. */
function claim(path: string) {
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), id: randomBytes(8).toString("hex") }), { mode: 0o600, flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** Which lock this is: a later one at the same path differs. */
function lockId(path: string) {
  try { return createHash("sha256").update(statSync(path).mtimeMs + readFileSync(path, "utf8")).digest("hex").slice(0, 12); }
  catch { return undefined; }
}

/**
 * Removes an abandoned lock. Only whoever claimed that very lock, by a file named after it, may: nobody else can remove
 * it meanwhile, nobody can take its place while it is there, and a slower process finds another lock and leaves it.
 * A claim is a lock like any other, so one left by a crash right here is cleared the same way.
 */
function clear(path: string) {
  const id = lockId(path);
  if (!id || !abandoned(path)) return;
  const mine = `${path}.${id}`;
  if (!claim(mine)) {
    clear(mine);
    if (!claim(mine)) return;
  }
  try { if (lockId(path) === id) rmSync(path, { force: true }); }
  finally { rmSync(mine, { force: true }); }
}

/** Takes the write lock, or throws 503 while another process holds it. */
function takeLock(lock: string) {
  if (claim(lock)) return;
  clear(lock);
  if (!claim(lock)) throw new HttpError(503, "Account data is busy. Try again.");
}

/** Read, change and write the file in one step. */
export function update<T>(change: (data: AuthData) => T): T {
  // The reset CLI can run in another process. Exclude concurrent writers
  // across the entire read, revision check and atomic rename.
  mkdirSync(dirname(config.authFile), { recursive: true });
  const lock = `${config.authFile}.lock`;
  takeLock(lock);
  writing = true;
  try {
    const data = load();
    const result = change(data);
    save(data);
    return result;
  } finally {
    writing = false;
    rmSync(lock, { force: true });
  }
}

export function requireRevision(data: AuthData, revision: string) {
  if (data.revision !== revision) throw new HttpError(409, "Account settings changed. Start again.");
}

export function changeCredentials<T>(revision: string, change: (data: AuthData) => T): T {
  return update((data) => {
    requireRevision(data, revision);
    data.revision = newToken();
    return change(data);
  });
}

/**
 * Validate the sign-in and record its session in the same write. The sign-in is logged once saved. `verifiedAt` is
 * when the owner last proved who they are: now for a password or passkey, or null so the session must re-verify
 * before sensitive changes.
 */
export function createSession(revision: string, finish?: (data: AuthData) => void, ip = "", client = "", verifiedAt?: number | null, how?: Verified): string {
  const token = newToken();
  const now = Date.now();
  const owner = update((d) => {
    requireRevision(d, revision);
    finish?.(d);
    if (!d.owner) throw new HttpError(401, "Sign in again.");
    d.sessions[hashToken(token)] = { client, createdAt: now, ...(verifiedAt === null ? {} : { verifiedAt: verifiedAt ?? now, ...(how ? { verifiedWith: how } : {}) }), expiresAt: now + config.sessionMs };
    return d.owner;
  });
  activity(owner.id, owner.name, "Sign-in", "Owner signed in", "", "", ip, ownerUserId({ owner }));
  return token;
}

export function identity(token: string | undefined, data = load()): Person | null {
  if (!token || !data.owner) return null;
  const session = data.sessions[hashToken(token)];
  if (!session || session.expiresAt <= Date.now()) return null;
  if (session.member === undefined) return { id: ownerUserId(data), username: data.owner.username, name: data.owner.name };
  const id = session.member;
  const account = memberAccount(data, id);
  if (!account || !openAccount(account)) return null;
  return { id, username: account.username, name: account.name || account.username };
}

/** An Admin or a User. Anyone not recorded as an Admin is a User, so a missing or unreadable role never raises access. */
export function memberRole(data: AuthData, id: string): MemberRole {
  return memberAccount(data, id)?.role === "Admin" ? "Admin" : "User";
}

/** The role of the account with this id: the one Owner, an Admin or a User. */
export function roleOf(data: AuthData, id: string): Role {
  return data.owner && ownerUserId(data) === id ? "Owner" : memberRole(data, id);
}

/** Whether an account can sign in at all: it hasn't ended, and if it waits for approval, that hasn't lapsed. */
const openAccount = (m: MemberAccount, now = Date.now()) => !(m.expiresAt !== undefined && m.expiresAt <= now) && !(m.waiting && m.waiting.until <= now);

/** Whether this account is let in and current: the Owner, or a member who was approved and hasn't ended. */
export function approved(data: AuthData, id: string | undefined): boolean {
  if (!id || !data.owner) return false;
  if (id === ownerUserId(data)) return true;
  const account = memberAccount(data, id);
  return !!account && !account.waiting && openAccount(account);
}

/** Whether whoever holds this session still waits to be let in. */
export function pendingApproval(data: AuthData, token: string | undefined) {
  const id = token ? data.sessions[hashToken(token)]?.member : undefined;
  return !!id && !!memberAccount(data, id)?.waiting && !!identity(token, data);
}

/** The Owner, or an approved Admin: who administers the server. It says nothing about devices (access.ts). */
export function isAdministrator(data: AuthData, id: string | undefined): boolean {
  return approved(data, id) && roleOf(data, id!) !== "User";
}

/** Whoever holds this session, when they administer the server. */
export function administrator(data: AuthData, token: string | undefined) {
  const who = identity(token, data);
  return who && isAdministrator(data, who.id) ? who : undefined;
}

/** Only the Owner's own session. */
export function ownerIdentity(data: AuthData, token: string | undefined) {
  const who = identity(token, data);
  return who && who.id === ownerUserId(data) ? who : undefined;
}

/** The member account with this id. Never looks anyone up by username: see accountByUsername for sign-in. */
export function memberAccount(data: AuthData, id: string): MemberAccount | undefined {
  return id ? data.members?.find(m => m.id === id) : undefined;
}

/** The username of the account with this id, the Owner's included. Empty when there is none. */
export function usernameOf(data: AuthData, id: string): string {
  return data.owner && ownerUserId(data) === id ? data.owner.username : memberAccount(data, id)?.username ?? "";
}

/**
 * The account that has this username now, for sign-in and for typed names: its id and whether it is the Owner. The only
 * place a username is turned into an id. Old usernames never match.
 */
export function accountByUsername(data: AuthData, username: string): { id: string; owner: boolean } | undefined {
  const name = username.toLowerCase();
  if (!name) return undefined;
  if (data.owner && data.owner.username.toLowerCase() === name) return { id: ownerUserId(data), owner: true };
  const member = data.members?.find(m => m.username.toLowerCase() === name);
  return member ? { id: member.id, owner: false } : undefined;
}

/** The current name with the username, for approval events. */
export function memberLabel(data: AuthData, id: string) {
  const username = usernameOf(data, id);
  const name = data.owner && ownerUserId(data) === id ? data.owner.name : memberAccount(data, id)?.name;
  return !name || name === username ? username || "an account that was removed" : name + " (" + username + ")";
}

/** Whether a grant still counts: accepted and not ended, or within the time to be claimed and approved. */
export function active(g: Grant) {
  return (g.expiresAt === null || g.expiresAt > Date.now()) && (g.accepted || g.inviteUntil > Date.now());
}

/** When this account ends, or null for no end. A grant may end sooner. */
export const accessEnd = (data: AuthData, id: string): number | null => memberAccount(data, id)?.expiresAt ?? null;

/**
 * Signs a member in, by the id of their account. `claim` runs first inside the write (a new account is made there).
 * Sign-in routes find the id from the typed username with accountByUsername; tests pass the id they seeded.
 */
export function memberSession(id: string, claim?: (d: AuthData) => void, ip = "", client = "", expectHash?: string, how?: Verified) {
  const token = newToken();
  const done = update(d => {
    if (expectHash !== undefined && memberAccount(d, id)?.password?.hash !== expectHash)
      throw new HttpError(401, "Sign in again with your current password.");
    claim?.(d);
    const member = memberAccount(d, id);
    if (!d.owner || !member || !openAccount(member)) throw new HttpError(403, "No current invitation.");
    const now = Date.now();
    d.sessions[hashToken(token)] = { client, member: id, createdAt: now, verifiedAt: now, ...(how ? { verifiedWith: how } : {}), expiresAt: now + config.sessionMs };
    return { owner: d.owner, name: member.name || member.username };
  });
  activity(done.owner.id, done.name, "Sign-in", "Member signed in", "", "", ip, id);
  return token;
}

export function sessionIsValid(token: string | undefined, data = load()): boolean {
  if (!token) return false;
  const s = data.sessions[hashToken(token)];
  return !!s && s.member === undefined && s.expiresAt > Date.now();
}

/** How long a passkey (or other) confirmation keeps working, in minutes. "Every time" still lets the retry of the action through. */
export const REVERIFY_OPTIONS = [0, 1, 5, 15] as const;
export const REVERIFY_DEFAULT = 5;
const RETRY_MS = 20_000;

/** The server-wide "Ask for passkey again after" setting, from global settings. */
export function reverifyMinutes(data: Pick<AuthData, "server">): number {
  const v = data.server?.reverify_minutes;
  return typeof v === "number" && (REVERIFY_OPTIONS as readonly number[]).includes(v) ? v : REVERIFY_DEFAULT;
}

export function freshVerification(at: number | undefined, minutes = REVERIFY_DEFAULT) {
  const now = Date.now();
  return typeof at === "number" && at <= now && now - at < (minutes > 0 ? minutes * 60_000 : RETRY_MS);
}

export function recentlyVerified(data: AuthData, token: string) {
  return freshVerification(data.sessions[hashToken(token)]?.verifiedAt, reverifyMinutes(data));
}

/**
 * Actions that create lasting access (invitations, approvals, wider permissions, pairing) need the person to have
 * proved who they are in the last few minutes, as the terminal does. The dashboard asks and retries on `reverify`.
 */
export function requireStepUp(data: AuthData, token: string | undefined) {
  if (!token || !recentlyVerified(data, token)) throw new HttpError(403, "Confirm it's you to continue.", { reverify: true });
}

/**
 * A stronger step-up, for what can't be undone (deleting an account): the confirmation must be recent and made with a
 * passkey or security key, or a password and authenticator code. A password alone is not enough, so an account with
 * neither a passkey nor an authenticator app has to add one first.
 */
export function requireStrongStepUp(data: AuthData, token: string | undefined) {
  requireStepUp(data, token);
  const how = data.sessions[hashToken(token!)]?.verifiedWith;
  if (how !== "passkey" && how !== "2fa")
    throw new HttpError(403, "Confirm with a passkey or your authenticator app to continue. Add one in Account settings if you have none.", { reverify: true, strong: true });
}

/** How strongly someone can prove who they are again, from the sign-in methods their own account has now. */
export type Proof = "strong" | "password" | "none";

/**
 * What an account can do to confirm itself: a passkey or security key, or a password with an authenticator code, is
 * "strong". A password alone is "password". A password is needed for the authenticator app to count: re-verifying with a
 * code goes through the password. No usable method at all is "none".
 */
export function strongestProof(data: AuthData, accountId: string): Proof {
  const auth = ownerUserId(data) === accountId ? data : memberAccount(data, accountId);
  if (auth?.passkeys?.length || (auth?.password && auth.totp)) return "strong";
  return auth?.password ? "password" : "none";
}

/**
 * The step-up for deleting an account, set by the person doing it (`actorId`), never by the account being deleted:
 * - a passkey or authenticator confirmation if they have either (requireStrongStepUp),
 * - else a recent password confirmation,
 * - else, with no usable method, a recent sign-in (plus the typed username).
 * The server reads their account here; nothing the browser sends decides it.
 */
export function requireDeletionStepUp(data: AuthData, token: string | undefined, actorId: string, own: boolean) {
  const proof = strongestProof(data, actorId);
  // The dashboard reads `proof` to offer only the confirmation that will be accepted.
  const asked = (e: unknown) => e instanceof HttpError
    ? new HttpError(e.status, e.details?.strong ? "Confirm with a passkey, or a password and authenticator code, to continue." : e.message, { ...e.details, proof })
    : e;
  if (proof === "strong") {
    try { requireStrongStepUp(data, token); } catch (e) { throw asked(e); }
  } else if (proof === "password") {
    try { requireStepUp(data, token); } catch (e) { throw asked(e); }
    if (!data.sessions[hashToken(token!)]?.verifiedWith) throw asked(new HttpError(403, "Confirm it's you to continue.", { reverify: true }));
  } else if (!token || !recentlyVerified(data, token)) {
    throw new HttpError(403, own
      ? "Your sign-in is too old to delete this account. Sign out and sign in again."
      : "Your sign-in is too old to delete another account, and this account has no password or passkey to confirm with. Sign out and sign in again.");
  }
}

export function endSession(token: string | undefined, ip = "") {
  if (!token) return;
  const ended = update((d) => {
    const person = identity(token, d);
    delete d.sessions[hashToken(token)];
    return person && d.owner ? { owner: d.owner.id, name: person.name, id: person.id } : null;
  });
  if (ended) activity(ended.owner, ended.name, "Sign-in", "Signed out", "", "", ip, ended.id);
}

/** Sign out every other browser, keeping this one. */
export function endOtherSessions(data: AuthData, keep: string) {
  const kept = hashToken(keep);
  for (const hash of Object.keys(data.sessions)) if (hash !== kept) delete data.sessions[hash];
}
