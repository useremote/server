// Guards the dashboard's data folder before the server starts (main.ts) and before the reset command runs (reset.ts):
// - One server per folder. A lock file beside auth.json (lockDataDir) names the process that holds it. See there for how
//   it is created, kept alive and taken over.
// - The data schema. auth.json records the schema that wrote it, and the activity journal records its own in SQLite's
//   user_version. A build that reads an older auth.json backs it up to auth.json.backup-<schema>-<time> and migrates
//   it. A build older than either file refuses to start, so a downgraded dashboard never rewrites data it doesn't
//   understand. To roll back, run the newer version again, or restore the backup taken before the upgrade and start the
//   older one. See docs/development.md.
// - Backups hold every secret in auth.json. They are written owner-only where the platform has modes, and deleted
//   after BACKUP_DAYS or when more than BACKUPS exist (pruneBackups, at every start).
import { randomBytes } from "node:crypto";
import { restrictToOwner, writePrivateFile } from "./private-files.ts";
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateAccountIds, migrateAccounts } from "./usernames.ts";
import { migrateAccess } from "./access-migration.ts";

/** The auth.json schema this build reads and writes. Raise it, and add a step to MIGRATIONS, when the file changes shape. */
export const AUTH_SCHEMA = 5;
/** How many auth.json backups are kept. */
export const BACKUPS = 5;
/** Backups older than this many days are deleted: they hold secrets and revocations that have since changed. */
export const BACKUP_DAYS = 30;
/**
 * The activity journal's schema (SQLite user_version). Journals from before it was recorded read as 0 and are
 * brought up to it by activity.ts, which only adds columns. Raise it when the journal changes in a way an older
 * build can't read.
 */
export const ACTIVITY_SCHEMA = 1;
/** The activity journal beside an account file. */
export const activityFile = (authFile: string) => authFile + ".activity.sqlite";

/** What the last migration changed, for the start-up log (printed by prepareDataDir). */
export const migrationNotes: string[] = [];

/** Each step takes the data from schema `i` to `i + 1`. Schema 0 is a file from before the field existed. */
const MIGRATIONS: ((data: Record<string, unknown>, file: string) => void)[] = [
  () => {}, // 0 → 1: only the schema field is new.
  () => {}, // 1 → 2: older dashboards must refuse PIN-protected and multi-device invites.
  (data, file) => {
    // 2 → 3: accounts are told apart by username, not email; roles are Owner, Admin and User.
    const { usernames, invitations } = migrateAccounts(data);
    migrationNotes.push(`Accounts now sign in with usernames, made from their email addresses and names: ${Object.values(usernames).join(", ") || "none to name"}.`);
    if (invitations) migrationNotes.push(`${invitations} unclaimed invitation(s) were removed. Create new ones in Users.`);
    if (rewriteJournal(activityFile(file), usernames)) migrationNotes.push("The activity journal now names people by username.");
  },
  (data, file) => {
    // 3 → 4: every account has a permanent id, and grants, sessions, temporary permissions and history use it, not the username.
    const done = migrateAccountIds(data);
    migrationNotes.push(`${done.accounts} account(s) now have a permanent id. Grants, sessions and history follow the id, so usernames can change.`);
    if (rekeyJournal(activityFile(file), done)) migrationNotes.push("The activity journal now follows accounts by id.");
  },
  // 4 → 5: device access comes from owning a device or from a grant, never from a role.
  data => { migrationNotes.push(...migrateAccess(data).notes); },
];

/**
 * Follows the move to permanent ids in the activity journal, in one transaction and best effort (a journal that can't be
 * rewritten is left as it was): stream records are keyed by the new id, and sign-ins name the account they were about.
 * Other events keep the name they were recorded with: that is what they say.
 */
function rekeyJournal(journal: string, done: ReturnType<typeof migrateAccountIds>): boolean {
  if (!existsSync(journal) || statSync(journal).size === 0) return false;
  try {
    const db = new DatabaseSync(journal);
    try {
      const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      db.exec("BEGIN IMMEDIATE");
      if (has("streams")) for (const [old, id] of Object.entries(done.streamKeys)) db.prepare("UPDATE streams SET userId = ? WHERE userId = ?").run(id, old);
      if (has("activity")) {
        const column = db.prepare("SELECT 1 FROM pragma_table_info('activity') WHERE name='userId'").get();
        if (!column) db.exec("ALTER TABLE activity ADD COLUMN userId TEXT NOT NULL DEFAULT ''");
        if (done.owner) db.prepare("UPDATE activity SET userId = ? WHERE tag='Sign-in' AND text IN ('Owner signed in','Owner re-verified')").run(done.owner);
        for (const [username, id] of Object.entries(done.members))
          db.prepare("UPDATE activity SET userId = ? WHERE tag='Sign-in' AND text = 'Member signed in' AND user = ?").run(id, username);
      }
      db.exec("COMMIT");
      return true;
    } catch {
      try { db.exec("ROLLBACK"); } catch { /* nothing was started */ }
      return false;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * Names people by username in the activity journal, where it recorded their email address. In one transaction, and
 * best effort: a journal that can't be rewritten is left as it was.
 */
function rewriteJournal(journal: string, usernames: Record<string, string>): boolean {
  const pairs = Object.entries(usernames);
  if (!pairs.length || !existsSync(journal) || statSync(journal).size === 0) return false;
  try {
    const db = new DatabaseSync(journal);
    try {
      db.exec("BEGIN");
      for (const [email, username] of pairs) {
        db.prepare("UPDATE activity SET user = ? WHERE lower(user) = ?").run(username, email);
        db.prepare("UPDATE activity SET target = ? WHERE lower(target) = ?").run(username, email);
        db.prepare("UPDATE activity SET text = replace(text, ?, ?) WHERE instr(text, ?) > 0").run(email, username, email);
        db.prepare("UPDATE streams SET user = ? WHERE lower(user) = ?").run(username, email);
      }
      db.exec("COMMIT");
      return true;
    } catch {
      try { db.exec("ROLLBACK"); } catch { /* nothing was started */ }
      return false;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export class DataError extends Error {}
/** The data folder is held by another dashboard. */
export class LockHeld extends DataError {}

/** Reads the account file and its schema, refusing an unreadable or newer one. Null when there is no file. */
function readAuth(file: string): { data: Record<string, unknown>; schema: number } | null {
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, "utf8");
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new DataError(`${file} isn't valid JSON. Restore it from a backup (${basename(file)}.backup-*) before starting Remote.`);
  }
  const schema = data.schema === undefined ? 0 : data.schema;
  if (typeof schema !== "number" || !Number.isSafeInteger(schema) || schema < 0)
    throw new DataError(`${file} has an unreadable data schema. Restore it from a backup before starting Remote.`);
  if (schema > AUTH_SCHEMA)
    throw new DataError(
      `${file} was written by a newer Remote dashboard (data schema ${schema}; this version reads up to ${AUTH_SCHEMA}). ` +
        `Run that newer version again, or restore the backup taken before it upgraded the file.`,
    );
  return { data, schema };
}

/** Refuses an account file this build can't read, without changing it. */
export function checkAuthSchema(file: string) {
  readAuth(file);
}

/** Refuses an activity journal schema newer than this build's (activity.ts checks it again whenever it sets the journal up). */
export function refuseNewerActivity(file: string, version: number) {
  if (version > ACTIVITY_SCHEMA)
    throw new DataError(
      `${file} was written by a newer Remote dashboard (journal schema ${version}; this version reads up to ${ACTIVITY_SCHEMA}). ` +
        `Run that newer version again, or restore the journal from a backup taken before it upgraded.`,
    );
}

/** Refuses an activity journal this build can't read, without changing it. No journal is fine: it is created when needed. */
export function checkActivitySchema(file: string) {
  if (!existsSync(file) || statSync(file).size === 0) return;
  let version: number;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
    } finally {
      db.close();
    }
  } catch (e) {
    throw new DataError(`${file} can't be read as an activity journal (${(e as Error).message}). Restore it from a backup before starting Remote.`);
  }
  refuseNewerActivity(file, version);
}

/** Checks, backs up and migrates the account file. Returns the backup's path when it migrated, "" otherwise. */
export function prepareAuthFile(file: string, now = new Date()): string {
  const found = readAuth(file);
  if (!found || found.schema === AUTH_SCHEMA) return "";
  const { data, schema } = found;
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backup = `${file}.backup-${schema}-${stamp}`;
  writePrivateFile(backup, readFileSync(file), { exclusive: true });
  migrationNotes.length = 0;
  for (let s = schema; s < AUTH_SCHEMA; s++) MIGRATIONS[s]!(data, file);
  data.schema = AUTH_SCHEMA;
  writePrivateFile(file, JSON.stringify(data, null, 2));
  pruneBackups(file, now.getTime());
  return backup;
}

/**
 * Keeps the newest BACKUPS backups of `file` and deletes any older than BACKUP_DAYS (by modification time). Their
 * names sort by time within a schema, and schemas only grow. Runs at every start, so backups age out even when
 * nothing migrates. Also narrows a remaining backup's mode to owner-only where the platform has modes.
 */
export function pruneBackups(file: string, now = Date.now()) {
  const dir = dirname(file);
  const prefix = `${basename(file)}.backup-`;
  const key = (name: string) => {
    const m = /^(\d+)-(.*)$/.exec(name.slice(prefix.length));
    return m ? [Number(m[1]), m[2]!] as const : [-1, name] as const;
  };
  const backups = readdirSync(dir)
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      return x[0] !== y[0] ? x[0] - y[0] : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0;
    });
  const extra = Math.max(0, backups.length - BACKUPS);
  backups.forEach((name, i) => {
    const path = join(dir, name);
    try {
      if (i < extra || now - statSync(path).mtimeMs > BACKUP_DAYS * 86400_000) unlinkSync(path);
      else if (process.platform !== "win32") chmodSync(path, 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  });
}

/** Whether a process with this id runs on this computer. EPERM means it runs as someone else. */
export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

let heldNonce: string | null = null;
/** The random nonce in the lock this process holds, or null. A stop request must carry it (managed.ts). */
export const lockNonce = () => heldNonce;

/** The lock file's name in the data folder. */
export const LOCK_FILE = "dashboard.lock";
/** How often a held lock is touched. */
export const LOCK_HEARTBEAT_MS = 10_000;
/** A lock not touched for this long is abandoned, whatever process now has its pid. */
export const LOCK_STALE_MS = 60_000;

type Holder = { pid?: unknown; host?: unknown; nonce?: unknown; startedAt?: unknown };
type Found = { holder: Holder | null; age: number };

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The lock's record and how long since it was last touched, or null when there is none. A partial record reads as null holder. */
function readLock(path: string): Found | null {
  let raw: string;
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let holder: Holder | null = null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) holder = parsed as Holder;
  } catch {}
  return { holder, age: Date.now() - mtime };
}

/**
 * Creates `path` holding `body`, or throws EEXIST. The body is written to a private file first and hard-linked into
 * place, so the lock is never seen half-written. Where hard links don't work, it falls back to an exclusive create and
 * a write; a reader treats a partial record as held until it is stale.
 */
function createExclusive(path: string, body: string) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  // Private before the body is written: it holds the nonce that `remote-server stop` must show (managed.ts).
  const tfd = openSync(tmp, "wx", 0o600);
  try {
    restrictToOwner(tmp);
    writeSync(tfd, body);
  } catch (e) {
    closeSync(tfd);
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  closeSync(tfd);
  try {
    try {
      linkSync(tmp, path);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw e;
    }
    const fd = openSync(path, "wx", 0o600);
    try {
      restrictToOwner(path);
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

/** Windows briefly refuses a file that another process is deleting or scanning. */
const busyFile = (e: unknown) => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");

/**
 * Runs `work` while holding `<lock>.takeover`, so only one process at a time decides that a lock is abandoned and
 * removes it. Waits up to `waitMs` for another to finish. A takeover file older than LOCK_STALE_MS was left by a
 * process that stopped while recovering; it is never removed automatically.
 */
function withTakeover<T>(path: string, work: () => T, waitMs = 5000): T {
  const guard = `${path}.takeover`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      closeSync(openSync(guard, "wx", 0o600));
      break;
    } catch (e) {
      if (busyFile(e) && Date.now() < deadline) {
        pause(20);
        continue;
      }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let age: number;
      try {
        age = Date.now() - statSync(guard).mtimeMs;
      } catch {
        continue;
      }
      if (age > LOCK_STALE_MS)
        throw new LockHeld(
          `${guard} was left by a Remote dashboard that stopped while taking over ${path}. ` +
            `If no dashboard is running or starting on this folder, open Remote Server, choose Run tests, then Clear.`,
        );
      if (Date.now() >= deadline) throw new LockHeld(`Another Remote dashboard is starting on ${dirname(path)}. Try again in a moment.`);
      pause(20);
    }
  }
  try {
    return work();
  } finally {
    try {
      unlinkSync(guard);
    } catch {}
  }
}

/** Why a lock can't be taken, or "" when it is abandoned and may be removed. */
function refusal(dir: string, path: string, found: Found, isAlive: (pid: number) => boolean): string {
  const h = found.holder;
  const pid = typeof h?.pid === "number" && Number.isSafeInteger(h.pid) ? h.pid : 0;
  const seen = `last active ${Math.max(0, Math.round(found.age / 1000))} seconds ago`;
  // A lock from another computer (a shared folder) can't be checked from here, so it is never taken over.
  if (h && typeof h.host === "string" && h.host !== hostname())
    return (
      `Another Remote dashboard on ${h.host}${pid ? ` (process ${pid}, ${seen})` : ""} is using ${dir}. A lock from another computer is never ` +
      `taken over. Stop that dashboard, or give this one its own REMOTE_AUTH_FILE. If no dashboard runs on ${h.host} any more, ` +
      `delete ${path} by hand, then start this one.`
    );
  // Not touched for a while: its process has gone, even if another process now has the same id.
  if (found.age > LOCK_STALE_MS) return "";
  const release = `If none is running, the lock is released ${LOCK_STALE_MS / 1000} seconds after it was last active.`;
  // Recent but not readable yet: a dashboard is still writing it.
  if (!h) return `Another Remote dashboard is starting on ${dir}. ${release}`;
  if (pid > 0 && pid !== process.pid && isAlive(pid))
    return `Another Remote dashboard (process ${pid}, ${seen}) is using ${dir}. Stop it first, or give this one its own REMOTE_AUTH_FILE. ${release}`;
  return "";
}

function lost(message: string) {
  console.error(message);
  process.exit(1);
}

/**
 * Takes the data folder for this process. Throws LockHeld while another dashboard holds it. Returns a function that
 * lets it go, which also runs when the process exits.
 * - The lock is created atomically and never seen half-written (createExclusive).
 * - It records this process's id, computer and a random nonce, and its modification time is touched every
 *   LOCK_HEARTBEAT_MS. A lock whose process has ended, or that hasn't been touched for LOCK_STALE_MS (so a reused
 *   process id doesn't keep it), is abandoned.
 * - Only one process at a time removes an abandoned lock, after checking it again (withTakeover). Removing is the only
 *   way a lock goes away besides its holder releasing it, and creating is exclusive, so two dashboards starting
 *   together can't both hold it.
 * - A lock from another computer is never taken over; the error says how to recover.
 * - If the heartbeat finds the lock gone or someone else's (this process was stalled past LOCK_STALE_MS and another
 *   took over), `onLost` runs; by default it stops the process.
 */
export function lockDataDir(dir: string, isAlive = alive, onLost = lost): () => void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, LOCK_FILE);
  const nonce = randomBytes(16).toString("hex");
  // processStartedAt and entry let `remote-server stop` check that a process with this pid is still this server
  // before it ends one by force (apps/server/cli/lifecycle.ts).
  const mine = JSON.stringify({
    pid: process.pid, host: hostname(), nonce, startedAt: new Date().toISOString(),
    processStartedAt: Math.round(Date.now() - process.uptime() * 1000), entry: process.argv[1] ?? "",
  });
  const deadline = Date.now() + 2000;
  for (let attempt = 0; ; attempt++) {
    try {
      try {
        createExclusive(path, mine);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      if (attempt >= 3) throw new LockHeld(`Another Remote dashboard is starting on ${dir}. Try again in a moment.`);
      withTakeover(path, () => {
        const found = readLock(path);
        if (!found) return; // Released meanwhile: try again.
        const why = refusal(dir, path, found, isAlive);
        if (why) throw new LockHeld(why);
        unlinkSync(path);
      });
    } catch (e) {
      if (!busyFile(e) || Date.now() >= deadline) throw e;
      attempt--;
      pause(20);
    }
  }
  heldNonce = nonce;
  const ours = () => readLock(path)?.holder?.nonce === nonce;
  const beat = setInterval(() => {
    try {
      if (!ours()) {
        stop();
        onLost(`Remote dashboard: the lock on ${dir} (${path}) is no longer this process's. Another dashboard took it over; stopping.`);
        return;
      }
      const now = new Date();
      utimesSync(path, now, now);
    } catch {}
  }, LOCK_HEARTBEAT_MS);
  beat.unref();
  let held = true;
  const stop = () => {
    held = false;
    if (heldNonce === nonce) heldNonce = null;
    clearInterval(beat);
    process.off("exit", release);
  };
  const release = () => {
    if (!held) return;
    stop();
    try {
      withTakeover(path, () => {
        if (ours()) unlinkSync(path);
      }, 1000);
    } catch {}
  };
  process.once("exit", release);
  return release;
}

/**
 * Everything main.ts needs before serving: the folder lock, then the schema checks and backup retention. The reset
 * command uses it too (reset.ts).
 */
export function prepareDataDir(authFile: string) {
  const release = lockDataDir(dirname(authFile));
  try {
    const backup = prepareAuthFile(authFile);
    if (backup) {
      console.log(`Backed up ${basename(authFile)} to ${backup} and updated it to data schema ${AUTH_SCHEMA}.`);
      for (const note of migrationNotes) console.log(note);
    }
    else if (existsSync(dirname(authFile))) pruneBackups(authFile);
    checkActivitySchema(activityFile(authFile));
  } catch (e) {
    release();
    throw e;
  }
  // Ctrl+C and service stops end the process through exit, which lets the lock go.
  for (const signal of ["SIGINT", "SIGTERM"] as const) if (!process.listenerCount(signal)) process.once(signal, () => process.exit(0));
  return release;
}
