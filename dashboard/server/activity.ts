// Keep historical data out of the authentication file, which is read for live authorization.
// Never accept request bodies, URLs, headers, codes or authentication tokens as log fields.
import { DatabaseSync } from "node:sqlite";
import { closeSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { isIPv6 } from "node:net";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { config } from "./config.ts";
import { ACTIVITY_SCHEMA, activityFile, refuseNewerActivity } from "./data-dir.ts";
import { testValue } from "./testing.ts";

/** The peer address. Behind a reverse proxy (proxy mode, or REMOTE_TRUST_PROXY=1) the last X-Forwarded-For hop. */
export function clientAddress(req: IncomingMessage) {
  const forwarded = req.headers["x-forwarded-for"];
  if (config.trustProxy && typeof forwarded === "string") {
    const last = forwarded.split(",").at(-1)?.trim();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? "unknown";
}

/** A short browser and system name from a User-Agent, such as "Edge on Windows". Empty when unrecognized. */
export function clientName(userAgent: unknown) {
  if (typeof userAgent !== "string" || userAgent.length > 1024) return "";
  const browser = [["Edg/", "Edge"], ["EdgiOS/", "Edge"], ["OPR/", "Opera"], ["Firefox/", "Firefox"], ["FxiOS/", "Firefox"], ["CriOS/", "Chrome"],
    ["Chrome/", "Chrome"], ["Version/", "Safari"]].find(([token]) => userAgent.includes(token!))?.[1];
  const system = [[/Windows/, "Windows"], [/iPhone|iPad|iPod/, "iOS"], [/Android/, "Android"], [/CrOS/, "ChromeOS"],
    [/Macintosh|Mac OS X/, "macOS"], [/Linux/, "Linux"]].find(([pattern]) => (pattern as RegExp).test(userAgent))?.[1] as string | undefined;
  return browser && system ? `${browser} on ${system}` : browser ?? system ?? "";
}

type Category = "Session" | "Device" | "Pairing" | "Sign-in" | "Settings" | "Invite" | "User" | "History" | "Power" | "Terminal" | "Files" | "Security";
/** The access a stream ran with. Journals from before it was recorded list it as unknown. */
type Mode = "full" | "user" | "view";
const MODES: readonly string[] = ["full", "user", "view"];
/** Events about who may sign in, reach a device or change the record. The rest is ordinary activity. */
const SECURITY: readonly string[] = ["Sign-in", "Pairing", "Invite", "User", "History", "Power", "Settings", "Terminal", "Files", "Security"];
const SECURITY_SQL = SECURITY.map(t => `'${t}'`).join(",");
/** Ordinary activity rows kept. Security rows are never pruned, so a flood of sessions cannot erase them. */
const ORDINARY_KEEP = Number(testValue("ORDINARY_KEEP")) || 50_000;
/**
 * Routine events kept per person, for sign-ins and for the terminal: successful member sign-ins, sign-outs, and refused attempts to
 * reach a terminal the account doesn't have. A member signing in and out or retrying the terminal in a loop could otherwise grow
 * the journal without limit and bury the owner's other security events. The cap is applied as each one is recorded,
 * and they are listed apart from other security events. Every other security event is still never pruned.
 */
const ROUTINE_KEEP = Number(testValue("ROUTINE_KEEP")) || 500;
const ROUTINE: readonly (readonly [Category, string])[] = [["Sign-in", "Member signed in"], ["Sign-in", "Signed out"],
  ["Terminal", "Terminal refused: not allowed"], ["Terminal", "Terminal refused: not the owner"]];
const ROUTINE_SQL = "(" + ROUTINE.map(([tag, text]) => `(tag='${tag}' AND text='${text}')`).join(" OR ") + ")";
const routine = (tag: string, text: string) => ROUTINE.some(([t, x]) => t === tag && x === text);
/** Routine events in the owner's list, apart from the 1000 other security events so they can't push those out. */
const ROUTINE_SHOWN = 200;
const path = activityFile(config.authFile);

/** Every text failedSignIn records, for journals written before refused sign-ins were marked. */
const FAILURE_TEXTS = ["Passkey sign-in failed", "Password sign-in failed", "Authenticator code refused", "Member sign-in code refused"];

function setup(db: DatabaseSync) {
  // A journal from a newer dashboard is never changed (data-dir.ts also checks this at startup).
  const version = () => Number((db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
  refuseNewerActivity(path, version());
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity (
      id TEXT PRIMARY KEY, owner TEXT, time TEXT, user TEXT, tag TEXT, text TEXT, target TEXT, ip TEXT, deviceId TEXT,
      failure INTEGER NOT NULL DEFAULT 0, network TEXT
    );
    CREATE TABLE IF NOT EXISTS streams (
      id TEXT PRIMARY KEY, owner TEXT, userId TEXT, user TEXT, device TEXT, started INTEGER, ended INTEGER, result TEXT, client TEXT, access TEXT, deviceId TEXT
    );
  `);
  const has = (table: string, column: string) => !!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column);
  // Adds a column and fills it in, in one transaction that another dashboard process starting at once waits for.
  const migrate = (table: string, column: string, work: () => void) => {
    if (has(table, column)) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!has(table, column)) work();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  // Journals from before the client column.
  if (!has("streams", "client")) db.exec("ALTER TABLE streams ADD COLUMN client TEXT");
  // Journals from before the access a stream ran with was recorded.
  migrate("streams", "access", () => db.exec("ALTER TABLE streams ADD COLUMN access TEXT"));
  // Journals from before a stream named its device by id. Older ones stay with the person and the server Owner.
  migrate("streams", "deviceId", () => db.exec("ALTER TABLE streams ADD COLUMN deviceId TEXT"));
  // Journals from before events named the account they were about: add its permanent id (filled in by the account migration).
  migrate("activity", "userId", () => db.exec("ALTER TABLE activity ADD COLUMN userId TEXT NOT NULL DEFAULT ''"));
  // Journals from before refused sign-ins were kept apart: add the mark and set it on the ones already recorded.
  migrate("activity", "failure", () => {
    db.exec("ALTER TABLE activity ADD COLUMN failure INTEGER NOT NULL DEFAULT 0");
    db.prepare(`UPDATE activity SET failure=1 WHERE tag='Sign-in' AND text IN (${FAILURE_TEXTS.map(() => "?").join(",")})`).run(...FAILURE_TEXTS);
  });
  // Journals from before refused sign-ins were grouped by network: add the network of the ones already recorded.
  migrate("activity", "network", () => {
    db.exec("ALTER TABLE activity ADD COLUMN network TEXT");
    const set = db.prepare("UPDATE activity SET network=? WHERE rowid=?");
    for (const row of db.prepare("SELECT rowid AS row, ip FROM activity WHERE failure=1").all()) set.run(failureNetwork(String(row.ip ?? "")), row.row);
  });
  db.exec(`
    CREATE INDEX IF NOT EXISTS owner_activity ON activity(owner, time);
    CREATE INDEX IF NOT EXISTS owner_streams ON streams(owner, started);
    CREATE INDEX IF NOT EXISTS device_activity ON activity(owner, deviceId, time);
    CREATE INDEX IF NOT EXISTS failure_activity ON activity(owner, failure, time);
    CREATE INDEX IF NOT EXISTS failure_network ON activity(failure, network, time);
  `);
  if (version() < ACTIVITY_SCHEMA) db.exec(`PRAGMA user_version = ${ACTIVITY_SCHEMA}`);
}

/** How long a connection lasted, short enough for a table: "45 s", "5 min 3 s", "2 h 5 min". */
function spell(seconds: number) {
  const h = Math.floor(seconds / 3600), min = Math.floor(seconds / 60) % 60, s = seconds % 60;
  return (h ? [`${h} h`, min && `${min} min`] : [min && `${min} min`, (s || !min) && `${s} s`]).filter(Boolean).join(" ");
}

// The schema is set up once for each journal file, not on every call. A file replaced while the server runs
// (deleted, restored from a backup) has a different identity and is set up again.
let prepared = "";

// Each call opens its own connection and closes it, so the file is never held open between calls: a backup,
// a restore or a test's cleanup can replace or delete it. Waits up to 2 seconds for another connection's lock.
function journal<T>(work: (db: DatabaseSync) => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a", 0o600);
  let file: string;
  try {
    const stat = fstatSync(fd);
    file = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  } finally { closeSync(fd); }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    if (prepared !== file) {
      setup(db);
      prepared = file;
    }
    return work(db);
  } finally { db.close(); }
}

/**
 * Limits on refused sign-ins, so guessing cannot fill the journal, bury other events or hide another address's
 * refused sign-ins. Tests lower them.
 * - perClient: recorded per client address in each window. An IPv6 /64 counts as one address.
 * - perNetwork: recorded per IPv6 /48 in each window, across all its /64s. An IPv4 address is its own network.
 *   Past either limit, further attempts are counted in one row per address or network and window, whose text
 *   says how many were not recorded one by one.
 * - clients: addresses and networks tracked at once. Past it, new ones share one allowance and one such count.
 * - keepMs, keepRows: refused sign-ins older than keepMs are deleted. Past keepRows, the networks with the most
 *   rows lose their oldest first, so one network cannot push out another's. Nothing else in the journal is pruned.
 * - shown: refused sign-ins in the owner's event list, listed apart from the 500 other events and chosen the same
 *   way: the newest of each network, then the next newest of each, and so on.
 */
export const failureLimits = { perClient: 10, perNetwork: 20, windowMs: 10 * 60_000, clients: 1000, keepMs: 30 * 86400_000, keepRows: 5000, shown: 100 };
const PRUNE_EVERY_MS = 3600_000;
// Counts of attempts not recorded are written when they start, then at most once a second and whenever the owner
// reads the list, so a flood costs few writes.
const COUNT_EVERY_MS = 1000;
let pruned = 0;

// Refused sign-ins in turn: the newest of every network, then the next newest of every network, and so on.
const IN_TURN = "ROW_NUMBER() OVER (PARTITION BY network ORDER BY time DESC, rowid DESC)";

function prune(db: DatabaseSync, now: number) {
  pruned = now;
  db.prepare("DELETE FROM activity WHERE failure=1 AND time < ?").run(new Date(now - failureLimits.keepMs).toISOString());
  const { rows } = db.prepare("SELECT COUNT(*) AS rows FROM activity WHERE failure=1").get() as { rows: number };
  if (rows > failureLimits.keepRows) db.prepare(`DELETE FROM activity WHERE rowid IN (SELECT row FROM (
      SELECT rowid AS row, time, ${IN_TURN} AS turn FROM activity WHERE failure=1)
    ORDER BY turn, time DESC, row DESC LIMIT -1 OFFSET ?)`).run(failureLimits.keepRows);
  db.prepare(`DELETE FROM activity WHERE rowid IN (SELECT rowid FROM activity WHERE failure=0 AND tag NOT IN (${SECURITY_SQL})
    ORDER BY time DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(ORDINARY_KEEP);
  db.prepare(`DELETE FROM activity WHERE rowid IN (SELECT row FROM (
      SELECT rowid AS row, ROW_NUMBER() OVER (PARTITION BY owner, user, tag ORDER BY time DESC, rowid DESC) AS turn
      FROM activity WHERE failure=0 AND ${ROUTINE_SQL})
    WHERE turn > ?)`).run(ROUTINE_KEEP);
}

/** Inserts an event. A refused sign-in is given with the network it is kept and listed by. */
function record(owner: string, user: string, tag: Category, text: string, target: string, deviceId: string, ip: string, network?: string, userId = "") {
  journal(db => {
    const now = Date.now();
    db.prepare("INSERT INTO activity (id,owner,time,user,tag,text,target,ip,deviceId,failure,network,userId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(randomUUID(), owner, new Date(now).toISOString(), user, tag, text, target, ip, deviceId, network === undefined ? 0 : 1, network ?? null, userId);
    if (network !== undefined || now - pruned >= PRUNE_EVERY_MS) prune(db, now);
    else if (routine(tag, text)) db.prepare(`DELETE FROM activity WHERE rowid IN (SELECT rowid FROM activity
        WHERE owner=? AND user=? AND tag=? AND failure=0 AND ${ROUTINE_SQL} ORDER BY time DESC, rowid DESC LIMIT -1 OFFSET ?)`)
      .run(owner, user, tag, ROUTINE_KEEP);
  });
}

/** Writes an acknowledged host event once, even if the host retries after losing the reply. */
export function recordEmergencyLock(owner: string, deviceId: string, name: string, id: string, locked: boolean, at: number, ip: string) {
  journal(db => db.prepare(`INSERT INTO activity (id,owner,time,user,tag,text,target,ip,deviceId)
    VALUES (?,?,?,'Host app','Power',?,?,?,?) ON CONFLICT(id) DO NOTHING`)
    .run(`emergency-lock:${deviceId}:${id}`, owner, new Date(at).toISOString(),
      locked ? "Emergency lock turned on" : "Emergency lock turned off", name, ip, deviceId));
}

// A logging failure must never prevent revocation or disconnect. Call it after the change it records is saved.
// `user` is the name shown with the event, as it was then. `userId` is the permanent id of the account it was about,
// where there is one, so a later rename or removal doesn't break the link.
export function activity(owner: string, user: string, tag: Category, text: string, target = "", deviceId = "", ip = "", userId = "") {
  try {
    record(owner, user, tag, text, target, deviceId, ip, undefined, userId);
  } catch { console.error("Unable to record Remote activity."); }
}

/** Record the request before sending it so power actions fail closed if the audit journal is unavailable. */
export function powerRequested(owner: string, user: string, label: string, target: string, deviceId: string, ip: string) {
  record(owner, user, "Power", `${label} requested`, target, deviceId, ip);
}

/** Records that a terminal opened, throwing if it can't, so a terminal that can't be recorded is closed. Never its contents. */
export function terminalAudit(owner: string, user: string, text: string, target: string, deviceId: string, ip: string) {
  record(owner, user, "Terminal", text, target, deviceId, ip);
}

/** Records that a file manager opened, throwing if it can't, so one that can't be recorded is closed. */
export function filesAudit(owner: string, user: string, text: string, target: string, deviceId: string, ip: string) {
  record(owner, user, "Files", text, target, deviceId, ip);
}

/** An IPv4 address, also one mapped into IPv6, or the network of the first `groups` groups of an IPv6 address. */
function prefix(ip: string, groups: number) {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!isIPv6(ip)) return ip || "unknown";
  const [head = "", tail] = ip.split("%")[0]!.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const all = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  const kept = all.slice(0, groups).map(g => (parseInt(g, 16) || 0).toString(16));
  // The short form, such as 2001:db8::/48.
  return new URL(`http://[${[...kept, ...Array<string>(8 - groups).fill("0")].join(":")}]`).hostname.slice(1, -1) + "/" + groups * 16;
}

/** The address refused sign-ins are counted against: an IPv4 address, or the /64 network of an IPv6 address. */
export const failureClient = (ip: string) => prefix(ip, 4);
/** The network refused sign-ins are also capped, kept and listed by: an IPv4 address, or the /48 of an IPv6 address. */
export const failureNetwork = (ip: string) => prefix(ip, 3);

/** Attempts past a limit in one window, kept as one row whose count goes up as more arrive. */
type Count = { id: string; owner: string; user: string; ip: string; network: string; from: string; count: number; time: number; written: boolean };
type Allowance = { until: number; count: number; over?: Count };
const allowances = new Map<string, Allowance>();
let shared: Allowance = { until: 0, count: 0 };
// Counts changed since the last write. A new count is written at once, so these belong to allowances that
// existed then: never more than failureLimits.clients + 1.
const unwritten = new Set<Count>();
let countsWritten = 0;

/** The allowance of an address or network in this window, or undefined while too many are tracked. */
function allowance(key: string, now: number) {
  const found = allowances.get(key);
  if (found && found.until > now) return found;
  allowances.delete(key);
  if (allowances.size >= failureLimits.clients) for (const [k, item] of allowances) if (item.until <= now) allowances.delete(k);
  if (allowances.size >= failureLimits.clients) return undefined;
  const fresh = { until: now + failureLimits.windowMs, count: 0 };
  allowances.set(key, fresh);
  return fresh;
}

function writeCounts(db: DatabaseSync) {
  const insert = db.prepare(`INSERT INTO activity (id,owner,time,user,tag,text,target,ip,deviceId,failure,network)
    VALUES (?,?,?,?,'Sign-in',?,'',?,'',1,?) ON CONFLICT(id) DO UPDATE SET time=excluded.time, user=excluded.user, text=excluded.text`);
  let added = false;
  for (const c of unwritten) {
    const n = `${c.count} further refused sign-in${c.count === 1 ? "" : "s"}`;
    insert.run(c.id, c.owner, new Date(c.time).toISOString(), c.user, c.from ? `${n} from ${c.from} not recorded` : `Too many addresses: ${n} from new addresses not recorded`, c.ip, c.network);
    added ||= !c.written;
    c.written = true;
  }
  unwritten.clear();
  if (added) prune(db, Date.now());
}

/** Counts an attempt past a limit. `from` is empty for addresses past the tracking limit. */
function over(a: Allowance, now: number, count: Pick<Count, "owner" | "user" | "ip" | "network" | "from">) {
  const c = a.over ??= { id: randomUUID(), ...count, count: 0, time: now, written: false };
  c.count++;
  c.time = now;
  if (c.user !== count.user) c.user = "Several accounts";
  unwritten.add(c);
  if (c.written && now >= countsWritten && now - countsWritten < COUNT_EVERY_MS) return;
  countsWritten = now;
  journal(writeCounts);
}

/** Records a refused sign-in. `who` is the account identifier that was tried, never a password, code or token. Never throws. */
export function failedSignIn(owner: string, who: string, text: string, ip = "") {
  try {
    const now = Date.now();
    const user = who.slice(0, 254) || "Unknown";
    const client = failureClient(ip), network = failureNetwork(ip);
    // An IPv6 /48 is checked first and as a whole. Once its allowance is used up its /64s are not looked at,
    // so rotating through them adds no rows and does not fill the table of addresses.
    const checks: [key: string, limit: number, from: string][] = client === network ? [[client, failureLimits.perClient, "this address"]]
      : [[network, failureLimits.perNetwork, "this network"], [client, failureLimits.perClient, "this address"]];
    const used: Allowance[] = [];
    for (const [key, limit, from] of checks) {
      const own = allowance(key, now);
      if (!own && shared.until <= now) shared = { until: now + failureLimits.windowMs, count: 0 };
      const a = own ?? shared;
      if (used.includes(a)) continue;
      if (a.count >= (own ? limit : failureLimits.perClient)) {
        return over(a, now, own ? { owner, user, ip: key, network, from } : { owner, user, ip: "", network: "", from: "" });
      }
      used.push(a);
    }
    for (const a of used) a.count++;
    record(owner, user, "Sign-in", text, "", "", ip, network);
  } catch { console.error("Unable to record Remote activity."); }
}

/** `access` is the mode the stream runs with after every limit is applied. */
export function beginStream(owner: string, id: string, userId: string, user: string, device: string, started: number, client = "", access?: Mode, deviceId = "") {
  journal(db => db.prepare("INSERT INTO streams (id,owner,userId,user,device,started,client,access,deviceId) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, owner, userId, user, device, started, client, access && MODES.includes(access) ? access : null, deviceId));
}

/** The ended session `from` goes on as `id`, as one record. Returns false when that record is gone. */
export function continueStream(from: string, id: string, access: Mode) {
  return journal(db => db.prepare("UPDATE streams SET id=?, access=?, ended=NULL, result=NULL WHERE id=?").run(id, access, from).changes) === 1;
}

/** Who removed history, and from where, for the event that records it. */
type Actor = { user: string; ip: string };

// History is only ever removed with an event that says so: both are written in one transaction, so a deletion
// that cannot be recorded does not happen. Events are never removed here.
function audited(owner: string, actor: Actor, text: string, remove: (db: DatabaseSync) => { count: number; target: string }) {
  return journal(db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const { count, target } = remove(db);
      if (count) db.prepare("INSERT INTO activity (id,owner,time,user,tag,text,target,ip,deviceId) VALUES (?,?,?,?,'History',?,?,?,'')")
        .run(randomUUID(), owner, new Date(Date.now()).toISOString(), actor.user, text, target, actor.ip);
      db.exec("COMMIT");
      return count;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });
}

/**
 * Deletes one ended session from the owner's history and records that it did. Returns false when there is no
 * such ended session: a session still running is never deleted.
 */
export function deleteStream(owner: string, id: string, actor: Actor) {
  return audited(owner, actor, "Session record deleted", db => {
    const row = db.prepare("DELETE FROM streams WHERE owner=? AND id=? AND ended IS NOT NULL RETURNING device").get(owner, id);
    return { count: row ? 1 : 0, target: String(row?.device ?? "") };
  }) === 1;
}

/** Deletes every ended session of the owner's history, records that it did, and returns how many. Running sessions stay. */
export function clearStreams(owner: string, actor: Actor) {
  return audited(owner, actor, "Session history cleared", db => {
    const count = Number(db.prepare("DELETE FROM streams WHERE owner=? AND ended IS NOT NULL").run(owner).changes);
    return { count, target: `${count} session${count === 1 ? "" : "s"}` };
  });
}

/**
 * Deletes ordinary activity (anything outside SECURITY, never a refused sign-in) and records who did it. Security
 * events are never deleted: the category is decided here, from SECURITY, and never by the caller.
 */
export function clearActivity(owner: string, actor: Actor) {
  return audited(owner, actor, "Activity cleared", db => {
    const count = Number(db.prepare(`DELETE FROM activity WHERE owner=? AND failure=0 AND tag NOT IN (${SECURITY_SQL})`).run(owner).changes);
    return { count, target: `${count} event${count === 1 ? "" : "s"}` };
  });
}

export function finishStream(id: string, reason: string) {
  try {
    journal(db => db.prepare("UPDATE streams SET ended=?, result=? WHERE id=? AND ended IS NULL").run(Date.now(), reason, id));
  } catch { console.error("Unable to record stream end."); }
}

export function recoverStreams() {
  journal(db => db.prepare("UPDATE streams SET ended=?, result='Dashboard restarted (end estimated)' WHERE ended IS NULL").run(Date.now()));
}

type EventRow = { id: string; time: string; user: string; tag: string; text: string; target: string; ip: string; deviceId: string };
type StreamRow = { id: string; user: string; device: string; started: number; ended: number; result: string; client: string | null; access: string | null };

/**
 * Who reads the journal. Everyone sees what they did themselves and what happened on `devices`, the ones they manage.
 * Administrators also see events about no device, such as sign-ins and invitations. The server Owner also sees devices
 * being paired, removed, and coming and going, and records too old to name their device, but nothing else about `others`.
 */
export type RecordsView = { person: string; administrator: boolean; server: boolean; devices: string[]; others: string[] };

export function records(owner: string, view?: RecordsView) {
  return journal(db => {
    // The owner reads exact counts of attempts that were not recorded.
    if (unwritten.size) writeCounts(db);
    // Without a view, everything: for the server itself. One statement serves every viewer, so no list forgets the rule.
    const { $admin, ...reader } = { $all: view ? 0 : 1, $person: view?.person ?? "", $admin: view?.administrator ? 1 : 0, $server: view?.server ? 1 : 0,
      $devices: JSON.stringify(view?.devices ?? []), $others: JSON.stringify(view?.others ?? []), $owner: owner };
    const args = { ...reader, $admin };
    const known = "deviceId IN (SELECT value FROM json_each($devices))";
    const other = "deviceId IN (SELECT value FROM json_each($others))";
    const none = "COALESCE(deviceId,'')=''";
    // Security notes about one person, such as an emergency lock's, are theirs.
    const VISIBLE = `($all OR (userId<>'' AND userId=$person) OR ${known} OR ($admin AND ${none} AND tag<>'Security')
      OR ($server AND (tag IN ('Pairing','Device') OR ${none} OR NOT ${other})))`;
    const rows = db.prepare(`SELECT id,user,device,started,ended,result,client,access FROM streams WHERE owner=$owner AND ended IS NOT NULL
      AND ($all OR userId=$person OR ${known} OR ($server AND (${none} OR NOT ${other}))) ORDER BY started DESC LIMIT 500`).all(reader) as StreamRow[];
    const history = rows.map(row => {
      const seconds = Math.max(0, Math.floor((Number(row.ended) - Number(row.started)) / 1000));
      return { ...row, client: row.client ?? "", access: row.access && MODES.includes(row.access) ? row.access : "",
        started: new Date(Number(row.started)).toISOString(), ended: new Date(Number(row.ended)).toISOString(),
        duration: spell(seconds) };
    });
    // Refused sign-ins are listed apart, so a flood of them cannot push other events out of the list, and in
    // turn by network, so one network's flood cannot push out another's.
    // Your own events say where they came from only when it was you signing in: others act on your account too.
    const ip = `CASE WHEN $all OR $admin OR tag='Sign-in' OR ${known} THEN ip ELSE '' END AS ip`;
    const columns = `id,time,user,tag,text,target,${ip},deviceId`;
    const events = [
      // Security events are listed apart from ordinary activity, so a flood of sessions cannot push them out.
      ...db.prepare(`SELECT ${columns} FROM activity WHERE owner=$owner AND failure=0 AND tag IN (${SECURITY_SQL}) AND ${VISIBLE} AND NOT ${ROUTINE_SQL}
        ORDER BY time DESC, rowid DESC LIMIT 1000`).all(args) as EventRow[],
      ...db.prepare(`SELECT ${columns} FROM activity WHERE owner=$owner AND failure=0 AND ${VISIBLE} AND ${ROUTINE_SQL}
        ORDER BY time DESC, rowid DESC LIMIT ${ROUTINE_SHOWN}`).all(args) as EventRow[],
      ...db.prepare(`SELECT ${columns} FROM activity WHERE owner=$owner AND failure=0 AND tag NOT IN (${SECURITY_SQL}) AND ${VISIBLE}
        ORDER BY time DESC, rowid DESC LIMIT 500`).all(args) as EventRow[],
      ...db.prepare(`SELECT id,time,user,tag,text,target,ip,deviceId FROM (
          SELECT id,time,user,tag,text,target,ip,deviceId, rowid AS row, ${IN_TURN} AS turn FROM activity WHERE owner=? AND failure=1)
        WHERE ? ORDER BY turn, time DESC, row DESC LIMIT ?`).all(owner, !view || view.administrator ? 1 : 0, failureLimits.shown) as EventRow[],
    ].sort((a, b) => b.time.localeCompare(a.time)).map(e => ({ ...e, kind: SECURITY.includes(e.tag) ? "security" : "activity" }));
    const seen = db.prepare("SELECT deviceId, MAX(time) AS time FROM activity WHERE owner=? AND tag='Device' AND text IN ('Connected','Disconnected') GROUP BY deviceId").all(owner);
    // The most recent sign-in of each person, by the permanent id of their account.
    const signIns = db.prepare(`SELECT userId AS who, MAX(time) AS time FROM activity
      WHERE owner=? AND tag='Sign-in' AND text IN ('Owner signed in','Member signed in') AND userId<>'' GROUP BY who`).all(owner);
    return { history, events, lastSeen: new Map(seen.map(row => [row.deviceId, row.time])),
      lastSignIn: new Map(signIns.map(row => [String(row.who), String(row.time)])) };
  });
}
