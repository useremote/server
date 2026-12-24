// Usernames: how people sign in and are named. No email is kept anywhere. Accounts are told apart by their permanent id
// (store.ts), never by username, so a username can change. Lowercase letters, digits, dots, underscores and hyphens,
// 3 to 32 characters, starting with a letter or digit. Shared by registration (invites.ts), setup (auth.ts), renaming
// (accounts.ts) and the one-time moves of old data (migrateAccounts: email to username, schema 2 to 3; migrateAccountIds:
// permanent ids, schema 3 to 4), both run by data-dir.ts.
import { createHash, randomBytes } from "node:crypto";

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const USERNAME_HELP = "Use 3 to 32 letters, digits, dots, hyphens or underscores, starting with a letter or digit.";

/** The username as typed, lowercased and trimmed. Not checked: see isUsername. */
export const normalizeUsername = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");
export const isUsername = (value: string) => USERNAME_PATTERN.test(value);

/** A username-shaped word from the first source that has one: an email's local part, or a name. Never empty. */
export function usernameBase(...sources: string[]): string {
  for (const source of sources) {
    const word = source.split("@")[0]!
      .normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/[^a-z0-9._-]+/g, ".").replace(/([._-])[._-]+/g, "$1").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").slice(0, 28);
    if (word.length >= 3) return word;
    if (word) return (word + "123").slice(0, 3);
  }
  return "user";
}

/** `base`, or `base2`, `base3` and so on until it isn't in `taken`. The result is added to `taken`. */
export function uniqueUsername(base: string, taken: Set<string>): string {
  let name = base;
  for (let n = 2; taken.has(name); n++) name = base.slice(0, 32 - String(n).length) + n;
  taken.add(name);
  return name;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Data schema 2 to 3, on the parsed account file, in place and only once (data-dir.ts backs the file up first).
 * - Each account gets a username made from its email's local part, or its name, made unique. The owner is named first.
 * - Email is removed from the owner, accounts, grants, sessions and temporary permissions, which point at usernames.
 * - The Temporary User role is gone: those accounts become Users, and their access end stays on their grants.
 *   They keep what they had: no file transfers.
 * - Clipboard and elevated keys are explicit on every grant, as they were in effect (clipboard was on unless turned
 *   off; elevated keys count only with Full access, and Full access only reaches them with the switch).
 *   Access is Control (user) or View only (view) unless the switch is on: then Full.
 * - Invitations nobody had claimed are removed: they were addressed by email or lasted seven days, and invitations now
 *   last ten minutes. Returns what changed, for the log.
 */
export function migrateAccounts(data: Json): { usernames: Record<string, string>; invitations: number } {
  const taken = new Set<string>();
  const byEmail = new Map<string, string>();
  const claim = (email: string, name: string) => {
    const key = email.toLowerCase();
    if (key && byEmail.has(key)) return byEmail.get(key)!;
    const username = uniqueUsername(usernameBase(email, name), taken);
    if (key) byEmail.set(key, username);
    return username;
  };

  if (obj(data.owner)) {
    const owner = data.owner;
    owner.username = claim(str(owner.email), str(owner.name));
    delete owner.email;
  }
  const members = Array.isArray(data.members) ? data.members.filter(obj) : [];
  const temporary = new Set<string>();
  const explicit = new Set<string>();
  for (const m of members) {
    const email = str(m.email).toLowerCase();
    // Old accounts are named in the order the file lists them; the same email is never named twice.
    m.username = claim(email, str(m.name));
    if (m.role === "Temporary User") temporary.add(email);
    if (m.role === "Admin" || m.role === "User" || m.role === "Temporary User") explicit.add(email);
    if (m.role !== "Admin") delete m.role;
    delete m.email;
    delete m.emailVerified;
  }
  data.members = members;

  const owned = (email: string) => byEmail.get(email.toLowerCase()) ?? "";
  const grants = (Array.isArray(data.grants) ? data.grants : []).filter(obj);
  // A person with no Temporary User role who only had timed access was one by inference (the old role rules).
  const emails = [...new Set(grants.map(g => str(g.email).toLowerCase()).filter(Boolean))];
  for (const email of emails) {
    const theirs = grants.filter(g => str(g.email).toLowerCase() === email);
    if (!explicit.has(email) && theirs.length && theirs.every(g => g.hours || g.expiresAt)) temporary.add(email);
  }
  let invitations = 0;
  const kept: Json[] = [];
  for (const g of grants) {
    const email = str(g.email).toLowerCase();
    if (g.digest && !g.accepted && !g.pendingApproval) { invitations++; continue; }
    g.username = email ? claim(email, "") : "";
    delete g.email;
    const permissions: Json = obj(g.permissions) ? g.permissions : {};
    const files = permissions.files === true && !temporary.has(email);
    const elevated = permissions.elevated === true && g.access === "full";
    permissions.clipboard = permissions.clipboard !== false;
    permissions.files = files;
    permissions.elevated = elevated;
    g.permissions = permissions;
    if (g.access === "full" && !elevated) g.access = "user";
    // An Admin has every permission, and says so on their grants.
    if (members.some(m => m.username === g.username && m.role === "Admin")) {
      g.access = "full";
      g.allDevices = true;
      g.permissions = { clipboard: true, files: true, elevated: true, terminal: true };
    }
    kept.push(g);
  }
  data.grants = kept;

  const sessions = obj(data.sessions) ? data.sessions : {};
  for (const [hash, s] of Object.entries(sessions)) {
    if (!obj(s) || s.member === undefined) continue;
    const username = owned(str(s.member));
    if (username) s.member = username; else delete sessions[hash];
  }
  data.sessions = sessions;

  if (Array.isArray(data.overrides)) {
    data.overrides = data.overrides.filter(obj).flatMap(o => {
      const username = owned(str(o.email));
      if (!username) return [];
      delete o.email;
      return [{ ...o, username }];
    });
  }
  const usernames = Object.fromEntries(byEmail);
  return { usernames, invitations };
}

/** The id a member's stream records carried before schema 4: the hash of their username. */
const legacyKey = (username: string) => createHash("sha256").update(username).digest("base64url");
const newId = () => randomBytes(16).toString("base64url");

/**
 * Data schema 3 to 4, on the parsed account file, in place and only once (data-dir.ts backs the file up first).
 * Every account gets a permanent id, a random string made once, and everything that pointed at a username points at it:
 * - each member gets `id` (the Owner gets `userId`; `owner.id` stays the server's own key for the journal);
 * - grants and temporary permissions carry `userId` instead of `username`, and member sessions carry the id;
 * - someone with grants but no account record is given one, so they have an id too;
 * - grants of the Owner (there should be none), and sessions or temporary permissions of nobody, are dropped.
 * Returns what the journal needs to follow: the old key of each account's stream records, and the id of each username.
 */
export function migrateAccountIds(data: Json): { accounts: number; streamKeys: Record<string, string>; owner: string; members: Record<string, string> } {
  const owner = obj(data.owner) ? data.owner : undefined;
  const ownerName = owner ? str(owner.username) : "";
  const taken = new Set<string>();
  const fresh = () => { let id = newId(); while (taken.has(id)) id = newId(); taken.add(id); return id; };
  if (owner) {
    if (typeof owner.userId !== "string" || !owner.userId) owner.userId = fresh(); else taken.add(owner.userId);
  }
  const members = Array.isArray(data.members) ? data.members.filter(obj) : [];
  for (const m of members) {
    if (typeof m.id === "string" && m.id && !taken.has(m.id)) taken.add(m.id); else m.id = fresh();
  }
  const byName = new Map<string, string>(members.map(m => [str(m.username), str(m.id)]));
  const grants = (Array.isArray(data.grants) ? data.grants : []).filter(obj);
  for (const g of grants) {
    const username = str(g.username);
    if (username && username !== ownerName && !byName.has(username)) {
      const id = fresh();
      members.push({ id, username, name: username, createdAt: new Date().toISOString() });
      byName.set(username, id);
    }
  }
  data.members = members;
  const kept: Json[] = [];
  for (const g of grants) {
    const username = str(g.username);
    delete g.username;
    if (username && username === ownerName) continue;
    g.userId = username ? byName.get(username) ?? "" : str(g.userId);
    kept.push(g);
  }
  data.grants = kept;

  const sessions = obj(data.sessions) ? data.sessions : {};
  for (const [hash, s] of Object.entries(sessions)) {
    if (!obj(s) || s.member === undefined) continue;
    const id = byName.get(str(s.member));
    if (id) s.member = id; else delete sessions[hash];
  }
  data.sessions = sessions;
  if (Array.isArray(data.overrides)) {
    data.overrides = data.overrides.filter(obj).flatMap(o => {
      const id = byName.get(str(o.username));
      if (!id) return [];
      delete o.username;
      return [{ ...o, userId: id }];
    });
  }
  const streamKeys: Record<string, string> = {};
  if (owner) streamKeys[str(owner.id)] = str(owner.userId);
  for (const m of members) streamKeys[legacyKey(str(m.username))] = str(m.id);
  return { accounts: members.length + (owner ? 1 : 0), streamKeys, owner: owner ? str(owner.userId) : "", members: Object.fromEntries(byName) };
}
