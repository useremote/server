// Remote Server backups: one .rsbak file holding everything needed to bring a server back.
//
// Container (format 1), built from Node's own zlib and crypto:
//   gzip( "RSBAK\n" | header length, 4 bytes big-endian | header, UTF-8 JSON | file bodies, back to back )
//   header = { format: 1, createdAt, kind, version, files: [{ name, size, sha256 }] }
// Names are fixed: auth.json, activity.sqlite, server.json, tls/server.key, tls/server.crt. Restore checks the magic,
// every size and SHA-256, and refuses any other name, so a crafted file can't write outside the data folder.
//
// The activity journal is copied with VACUUM INTO, a consistent snapshot even while the server writes to it. auth.json
// is replaced atomically by the server, so reading it gives one whole version.
//
// Backups hold every secret the server has (sessions, password hashes, device credentials, the TLS key). They are
// written private to this account (mode 0600, or an owner-only ACL on Windows; private-files.ts) into <data>/backups,
// which is private too. A link where a backup, the backups folder or an export should be is refused.
//
// Sizes are capped (LIMITS, MAX_ARCHIVE_BYTES, MAX_CONTENT_BYTES) so a crafted archive can't exhaust memory: the
// compressed file is checked before it is read and gunzip stops at the largest content a backup can have.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AUTH_SCHEMA, activityFile } from "./data-dir.ts";
import { SERVER_FILE, type ServerSettings } from "./server-config.ts";
import { CERT_FILE, KEY_FILE, TLS_DIR } from "./tls.ts";
import { privateDir, refuseLink, stagePrivateFile, writePrivateFile } from "./private-files.ts";

export const MAGIC = Buffer.from("RSBAK\n");
export const FORMAT = 1;
export const BACKUP_DIR = "backups";
export const KINDS = ["manual", "automatic", "before-restore"] as const;
export type Kind = (typeof KINDS)[number];

export type Backup = { id: string; file: string; createdAt: string; kind: Kind; size: number };
type Entry = { name: string; size: number; sha256: string };
export type Header = { format: number; createdAt: string; kind: Kind; version: string; files: Entry[] };

export class BackupError extends Error {}

const MiB = 1024 * 1024;
/** The largest each archived file may be. */
export const LIMITS: Record<string, number> = {
  "auth.json": 32 * MiB,
  "activity.sqlite": 448 * MiB,
  [SERVER_FILE]: 1 * MiB,
  [`${TLS_DIR}/${KEY_FILE}`]: 64 * 1024,
  [`${TLS_DIR}/${CERT_FILE}`]: 64 * 1024,
};
const HEADER_MAX = 1 * MiB;
/** The most an archive can hold once decompressed: magic, header length, header and every file at its limit. */
export const MAX_CONTENT_BYTES = MAGIC.length + 4 + HEADER_MAX + Object.values(LIMITS).reduce((a, b) => a + b, 0);
/** The largest .rsbak file read. Compressed content is never much larger than the content itself. */
export const MAX_ARCHIVE_BYTES = MAX_CONTENT_BYTES + 16 * MiB;

/** Reads an archive file, refusing links and anything larger than any backup can be. */
export function readArchiveFile(file: string): Buffer {
  refuseLink(file);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new BackupError(`${file} doesn't exist.`);
  }
  if (size > MAX_ARCHIVE_BYTES) throw new BackupError(`${file} is larger than any Remote Server backup can be (${Math.round(size / MiB)} MB).`);
  return readFileSync(file);
}

const ID = /^remote-(\d{8})-(\d{6})(?:-(\d+))?-(manual|automatic|before-restore)$/;
const LAST_AUTOMATIC = "last-automatic.json";
const PENDING_AUTOMATIC = "pending-automatic.json";
const FIRST_AUTOMATIC = "first-automatic.json";

/** Where each archived name lives, for an account file. */
function places(authFile: string): Record<string, string> {
  const dir = join(authFile, "..");
  return {
    "auth.json": authFile,
    "activity.sqlite": activityFile(authFile),
    [SERVER_FILE]: join(dir, SERVER_FILE),
    [`${TLS_DIR}/${KEY_FILE}`]: join(dir, TLS_DIR, KEY_FILE),
    [`${TLS_DIR}/${CERT_FILE}`]: join(dir, TLS_DIR, CERT_FILE),
  };
}

export const backupDir = (authFile: string) => join(authFile, "..", BACKUP_DIR);

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A consistent copy of a SQLite file, taken with VACUUM INTO. */
function snapshot(db: string, scratch: string): Buffer {
  const out = join(scratch, `snapshot-${process.pid}-${Date.now()}.sqlite`);
  rmSync(out, { force: true });
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    conn.exec("PRAGMA busy_timeout = 5000");
    conn.prepare("VACUUM INTO ?").run(out);
  } finally {
    conn.close();
  }
  try {
    return readFileSync(out);
  } finally {
    rmSync(out, { force: true });
  }
}

/** Builds an archive of the data folder's current state. */
export function pack(authFile: string, kind: Kind, version: string, now = new Date()): Buffer {
  if (!existsSync(authFile)) throw new BackupError(`There is nothing to back up yet: ${authFile} doesn't exist.`);
  const scratch = backupDir(authFile);
  privateDir(scratch);
  const bodies: Buffer[] = [];
  const files: Entry[] = [];
  for (const [name, path] of Object.entries(places(authFile))) {
    if (!existsSync(path) || (name === "activity.sqlite" && statSync(path).size === 0)) continue;
    refuseLink(path);
    const body = name === "activity.sqlite" ? snapshot(path, scratch) : readFileSync(path);
    if (body.length > LIMITS[name]!)
      throw new BackupError(`${name} is too large to back up (${Math.round(body.length / MiB)} MB; at most ${LIMITS[name]! / MiB} MB). ${name === "activity.sqlite" ? "Clear old activity in the dashboard, then try again." : ""}`.trim());
    files.push({ name, size: body.length, sha256: sha(body) });
    bodies.push(body);
  }
  const header = Buffer.from(JSON.stringify({ format: FORMAT, createdAt: now.toISOString(), kind, version, files } satisfies Header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return gzipSync(Buffer.concat([MAGIC, length, header, ...bodies]));
}

/** Reads and checks an archive. Throws BackupError when it isn't a whole, untampered Remote Server backup. */
export function unpack(archive: Buffer): { header: Header; files: Map<string, Buffer> } {
  if (archive.length > MAX_ARCHIVE_BYTES) throw new BackupError("This file is larger than any Remote Server backup can be.");
  let raw: Buffer;
  try {
    raw = gunzipSync(archive, { maxOutputLength: MAX_CONTENT_BYTES });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError)
      throw new BackupError("This backup unpacks to more than any Remote Server backup can hold. It is damaged or not a real backup.");
    throw new BackupError("This isn't a Remote Server backup (.rsbak), or it is damaged.");
  }
  if (raw.length < MAGIC.length + 4 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError("This isn't a Remote Server backup (.rsbak).");
  const length = raw.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4;
  if (length > HEADER_MAX || start + length > raw.length) throw new BackupError("The backup's header is damaged.");
  let header: Header;
  try {
    header = JSON.parse(raw.subarray(start, start + length).toString("utf8")) as Header;
  } catch {
    throw new BackupError("The backup's header is damaged.");
  }
  if (header.format !== FORMAT) throw new BackupError(`This backup uses format ${String(header.format)}; this version reads format ${FORMAT}. Use a newer Remote Server.`);
  if (!Array.isArray(header.files)) throw new BackupError("The backup's header is damaged.");
  const allowed = Object.keys(places("auth.json"));
  const files = new Map<string, Buffer>();
  let at = start + length;
  for (const f of header.files) {
    if (!f || typeof f.name !== "string" || !allowed.includes(f.name) || files.has(f.name)) throw new BackupError(`The backup holds a file it shouldn't (${String(f?.name)}).`);
    if (!Number.isSafeInteger(f.size) || f.size < 0) throw new BackupError("The backup's header is damaged.");
    if (f.size > LIMITS[f.name]!) throw new BackupError(`${f.name} in the backup is larger than Remote allows (${LIMITS[f.name]! / MiB} MB).`);
    if (at + f.size > raw.length) throw new BackupError("The backup is cut short.");
    const body = raw.subarray(at, at + f.size);
    if (sha(body) !== f.sha256) throw new BackupError(`${f.name} in the backup doesn't match its checksum. The file is damaged.`);
    files.set(f.name, body);
    at += f.size;
  }
  if (at !== raw.length) throw new BackupError("The backup has unexpected data at its end.");
  if (!files.has("auth.json")) throw new BackupError("The backup has no auth.json.");
  let schema: unknown;
  try {
    schema = (JSON.parse(files.get("auth.json")!.toString("utf8")) as { schema?: unknown }).schema ?? 0;
  } catch {
    throw new BackupError("auth.json in the backup isn't valid JSON.");
  }
  if (typeof schema !== "number" || schema > AUTH_SCHEMA)
    throw new BackupError(`This backup was made by a newer Remote (data schema ${String(schema)}; this version reads up to ${AUTH_SCHEMA}). Use that version to restore it.`);
  return { header, files };
}

function stamp(now: Date) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

/** Creates a backup in <data>/backups and returns it. */
export function createBackup(authFile: string, kind: Kind, version: string, now = new Date()): Backup {
  const body = pack(authFile, kind, version, now);
  const dir = backupDir(authFile);
  privateDir(dir);
  let id = `remote-${stamp(now)}-${kind}`;
  for (let n = 2; existsSync(join(dir, `${id}.rsbak`)); n++) id = `remote-${stamp(now)}-${n}-${kind}`;
  const file = join(dir, `${id}.rsbak`);
  const automatic = kind === "automatic" ? JSON.stringify({ id, at: now.toISOString() }) : undefined;
  const pending = join(dir, PENDING_AUTOMATIC);
  if (automatic) writePrivateFile(pending, automatic);
  writePrivateFile(file, body, { exclusive: true });
  if (automatic) {
    writePrivateFile(join(dir, LAST_AUTOMATIC), automatic);
    rmSync(pending, { force: true });
    rmSync(join(dir, FIRST_AUTOMATIC), { force: true });
  }
  return { id, file, createdAt: now.toISOString(), kind, size: body.length };
}

/** The backups in <data>/backups, newest first. */
export function listBackups(authFile: string): Backup[] {
  const dir = backupDir(authFile);
  refuseLink(dir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: Backup[] = [];
  for (const name of names) {
    if (!name.endsWith(".rsbak")) continue;
    const id = name.slice(0, -6);
    const m = ID.exec(id);
    if (!m) continue;
    const [, d, t, , kind] = m;
    const at = new Date(Number(d!.slice(0, 4)), Number(d!.slice(4, 6)) - 1, Number(d!.slice(6, 8)), Number(t!.slice(0, 2)), Number(t!.slice(2, 4)), Number(t!.slice(4, 6)));
    const file = join(dir, name);
    let stats;
    try {
      stats = lstatSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    if (stats.isFile()) out.push({ id, file, createdAt: at.toISOString(), kind: kind as Kind, size: stats.size });
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
}

/** The backup with this id, or a BackupError. */
export function findBackup(authFile: string, id: string): Backup {
  const found = listBackups(authFile).find((b) => b.id === id);
  if (!found) throw new BackupError(`No backup ${id}. Choose one from the list of backups.`);
  return found;
}

/** Deletes a regular file selected by its listed id. A path or substituted link is never followed. */
export function deleteBackup(authFile: string, id: string): Backup {
  if (!ID.test(id)) throw new BackupError("Choose a backup id from the list of backups.");
  const dir = backupDir(authFile);
  refuseLink(join(dir, ".."));
  const backup = findBackup(authFile, id);
  refuseLink(dir);
  const fixedDir = realpathSync(dir);
  const file = join(fixedDir, `${backup.id}.rsbak`);
  refuseLink(file);
  if (!lstatSync(file).isFile()) throw new BackupError("That backup is no longer a file.");
  unlinkSync(file);
  return backup;
}

/** Copies a backup to `target`, private to this account. Never replaces or follows an existing file or link. */
export function exportBackup(authFile: string, id: string, target: string) {
  const b = findBackup(authFile, id);
  if (existsSync(target)) throw new BackupError(`${target} already exists. Choose another file name.`);
  try {
    writePrivateFile(target, readArchiveFile(b.file), { exclusive: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new BackupError(`${target} already exists. Choose another file name.`);
    throw e;
  }
  return target;
}

const SIDECARS = ["-wal", "-shm", "-journal"];

/** Checks a staged database file before it replaces the live one. */
function checkDatabase(file: string) {
  let rows: string[];
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      rows = (db.prepare("PRAGMA quick_check").all() as { quick_check: string }[]).map((r) => r.quick_check);
    } finally {
      db.close();
    }
  } catch (e) {
    throw new BackupError(`activity.sqlite in the backup can't be opened: ${(e as Error).message}`);
  }
  if (rows.length !== 1 || rows[0] !== "ok") throw new BackupError(`activity.sqlite in the backup is damaged: ${rows.slice(0, 3).join("; ")}`);
}

/**
 * Puts an archive's files in place. The caller has taken the maintenance lock, stopped the server and taken a "before
 * restore" backup.
 * 1. Every file is checked (unpack) and written to a private temporary file beside its target; the journal is opened
 *    and checked there. Nothing live has changed yet.
 * 2. Each current file, and the journal's -wal, -shm and -journal files, is renamed aside, and the staged file renamed
 *    into its place. server.json and the TLS files are replaced only when the backup has them; a backup without a
 *    journal (none had been written yet) leaves none.
 * 3. If any rename fails, everything renamed is put back as it was, and the error says so. Only once every file is in
 *    place are the old files and the old journal's sidecars deleted, so SQLite never replays an old journal onto the
 *    restored database.
 * `failAfter` makes step 2 fail after that many replacements, for tests.
 */
export function restoreArchive(authFile: string, archive: Buffer, { failAfter = -1 } = {}): Header {
  const { header, files } = unpack(archive);
  const where = places(authFile);
  const dir = join(authFile, "..");
  privateDir(dir);
  if ([...files.keys()].some((n) => n.startsWith(`${TLS_DIR}/`))) privateDir(join(dir, TLS_DIR));
  for (const path of Object.values(where)) refuseLink(path);

  // 1. Stage and check.
  const staged = new Map<string, string>();
  try {
    for (const [name, body] of files) staged.set(name, stagePrivateFile(where[name]!, body, "restore"));
    if (staged.has("activity.sqlite")) checkDatabase(staged.get("activity.sqlite")!);
  } catch (e) {
    for (const tmp of staged.values()) rmSync(tmp, { force: true });
    throw e;
  }

  // 2. Swap, remembering how to undo each step.
  const db = where["activity.sqlite"]!;
  const aside: { path: string; old: string }[] = [];
  const placed: string[] = [];
  const tag = `restore-old-${Date.now().toString(36)}`;
  const moveAside = (path: string) => {
    if (!existsSync(path)) return;
    const old = `${path}.${tag}`;
    renameSync(path, old);
    aside.push({ path, old });
  };
  let done = 0;
  try {
    // The old journal's sidecars go first, with it, whether or not the backup has a journal.
    for (const extra of SIDECARS) moveAside(db + extra);
    if (!files.has("activity.sqlite")) moveAside(db);
    for (const [name, tmp] of staged) {
      if (done === failAfter) throw new Error("Simulated failure while restoring");
      const path = where[name]!;
      moveAside(path);
      renameSync(tmp, path);
      placed.push(path);
      staged.delete(name);
      done++;
    }
  } catch (e) {
    const problems: string[] = [];
    for (const path of placed.reverse()) {
      try { rmSync(path, { force: true }); } catch (err) { problems.push((err as Error).message); }
    }
    for (const { path, old } of aside.reverse()) {
      try { renameSync(old, path); } catch (err) { problems.push((err as Error).message); }
    }
    for (const tmp of staged.values()) rmSync(tmp, { force: true });
    throw new BackupError(problems.length
      ? `Restoring failed (${(e as Error).message}) and putting the old files back failed too (${problems.join("; ")}). Restore the "before restore" backup.`
      : `Restoring failed, so nothing was changed: ${(e as Error).message}`);
  }

  // 3. Every file is in place: the old ones can go.
  for (const { old } of aside) rmSync(old, { force: true });
  return header;
}

/** Deletes expired automatic backups, keeping the newest even after a long gap between runs. */
export function pruneBackups(authFile: string, keepDays: number, now = Date.now()): string[] {
  const removed: string[] = [];
  const automatic = listBackups(authFile).filter((b) => b.kind === "automatic");
  if (automatic.length <= 1) return removed;
  const latest = lastAutomatic(authFile, automatic);
  const keep = automatic.find((b) => b.id === latest?.id) ?? automatic[0];
  for (const b of automatic) {
    if (b !== keep && now - Date.parse(b.createdAt) > keepDays * 86400_000) {
      try {
        unlinkSync(b.file);
        removed.push(b.id);
      } catch {}
    }
  }
  return removed;
}

function readBackupRecord(file: string): unknown {
  refuseLink(file);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

function automaticRecord(file: string): { id: string; at: Date } | undefined {
  const value = readBackupRecord(file) as { id?: string; at?: string } | null | undefined;
  if (typeof value?.id === "string" && ID.test(value.id) && value.id.endsWith("-automatic")
    && typeof value.at === "string" && Number.isFinite(Date.parse(value.at))) {
    return { id: value.id, at: new Date(value.at) };
  }
}

function lastAutomatic(authFile: string, backups?: Backup[]): { id: string; at: Date } | undefined {
  const dir = backupDir(authFile);
  refuseLink(dir);
  const recorded = automaticRecord(join(dir, LAST_AUTOMATIC));
  const pending = automaticRecord(join(dir, PENDING_AUTOMATIC));
  // If a crash left the archive in place before updating the record, it still counts as one successful run.
  if (pending && lstatSync(join(dir, `${pending.id}.rsbak`), { throwIfNoEntry: false })?.isFile()) return pending;
  if (recorded) return recorded;
  // Older versions recorded the date in the local filename. The file's timestamp survives a time zone change.
  let latest: { id: string; at: Date } | undefined;
  for (const backup of backups ?? listBackups(authFile).filter((b) => b.kind === "automatic")) {
    try {
      const at = lstatSync(backup.file).mtime;
      if (!latest || at > latest.at) latest = { id: backup.id, at };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return latest;
}

type Schedule = Pick<ServerSettings["backups"], "daily" | "hour"> &
  Partial<Pick<ServerSettings["backups"], "minute" | "every" | "unit">>;

/** Hourly schedules use elapsed time. Day and week schedules use the server's current local calendar. */
export function nextAutomaticBackup(schedule: Schedule, last: Date | undefined, now: Date): Date {
  const every = schedule.every ?? 1;
  if (schedule.unit === "hours") return last ? new Date(last.getTime() + every * 3600_000) : now;
  const due = new Date(last ?? now);
  if (last) due.setDate(due.getDate() + every * (schedule.unit === "weeks" ? 7 : 1));
  due.setHours(schedule.hour, schedule.minute ?? 0, 0, 0);
  return due;
}

/** A missed interval produces one backup. Manual backups and deleting an archive leave the schedule alone. */
export function backupDue(authFile: string, schedule: Schedule, now = new Date()): boolean {
  if (!schedule.daily || !existsSync(authFile)) return false;
  const previous = lastAutomatic(authFile);
  if (previous || schedule.unit === "hours") return nextAutomaticBackup(schedule, previous?.at, now) <= now;

  const dir = backupDir(authFile);
  const file = join(dir, FIRST_AUTOMATIC);
  const setting = `${schedule.hour}:${schedule.minute ?? 0}`;
  const first = readBackupRecord(file) as { setting?: string; day?: number[] } | null | undefined;
  if (first?.setting === setting && Array.isArray(first.day) && first.day.length === 3 && first.day.every(Number.isInteger)) {
    const [year, month, day] = first.day as [number, number, number];
    return new Date(year, month, day, schedule.hour, schedule.minute ?? 0) <= now;
  }
  if (nextAutomaticBackup(schedule, undefined, now) <= now) return true;
  privateDir(dir);
  writePrivateFile(file, JSON.stringify({ setting, day: [now.getFullYear(), now.getMonth(), now.getDate()] }));
  return false;
}
