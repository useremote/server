// Files only this account may read: the TLS key, backups and their exports, the setup secret and the folder lock.
// - Elsewhere: modes 0600 for files and 0700 for folders.
// - Windows: an ACL with inheritance removed that grants full control to this account and SYSTEM only (icacls), set on
//   the empty file before anything is written to it, so no other account sees a moment of its content.
// - A link (symlink, or a junction on Windows) where one of these files or folders should be is refused, so a planted
//   link can't send a secret somewhere else or swap in a file from elsewhere.
// - Files are written to an exclusive, randomly named temporary file in the same folder and renamed into place.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export class PrivateFileError extends Error {}

const SYSTEM_SID = "S-1-5-18";
/** Windows tools by full path: a PATH with Git or MSYS first finds their own whoami instead. */
export const system32 = (exe: string) => `${process.env.SystemRoot || "C:\\Windows"}\\System32\\${exe}`;

/** Throws when `path` is a symlink or junction. A missing path is fine. */
export function refuseLink(path: string) {
  let link: boolean;
  try {
    link = lstatSync(path).isSymbolicLink();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  if (link) throw new PrivateFileError(`${path} is a link to somewhere else. Remote doesn't follow links for files that hold secrets: delete the link, then try again.`);
}

let sid: string | null | undefined;

/** This Windows account's security identifier, from whoami. Exported for tests. */
export function currentUserSid(): string | null {
  if (sid !== undefined) return sid;
  try {
    const out = execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
    sid = /"(S-1-[\d-]+)"/.exec(out)?.[1] ?? null;
  } catch {
    sid = null;
  }
  return sid;
}

/** The icacls arguments that leave `path` to this account and SYSTEM only. Exported for tests. */
export function icaclsArgs(path: string, user: string, dir: boolean): string[] {
  const rights = dir ? "(OI)(CI)F" : "F";
  return [path, "/inheritance:r", "/grant:r", `*${user}:${rights}`, "/grant:r", `*${SYSTEM_SID}:${rights}`, "/q"];
}

/** Leaves `path` readable and writable by this account only. Throws when that can't be done. */
export function restrictToOwner(path: string, dir = false) {
  if (process.platform !== "win32") {
    chmodSync(path, dir ? 0o700 : 0o600);
    return;
  }
  const user = currentUserSid();
  if (!user) throw new PrivateFileError(`Can't find this Windows account, so ${path} can't be made private.`);
  try {
    execFileSync(system32("icacls.exe"), icaclsArgs(path, user, dir), { windowsHide: true, timeout: 15_000, stdio: "ignore" });
  } catch {
    throw new PrivateFileError(`Can't make ${path} private to this account (icacls failed). Keep the data folder on a local NTFS drive.`);
  }
}

/** Creates `dir` if needed and leaves it to this account only. Refuses a link. */
export function privateDir(dir: string) {
  refuseLink(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  refuseLink(dir);
  restrictToOwner(dir, true);
}

/**
 * Writes `body` to a new file beside `path` with a random name (opened exclusively, made private while still empty,
 * flushed to disk) and returns that name. The caller renames it into place, or removes it.
 */
export function stagePrivateFile(path: string, body: string | Uint8Array, tag = "tmp"): string {
  refuseLink(path);
  refuseLink(dirname(path));
  const tmp = `${path}.${randomBytes(8).toString("hex")}.${tag}`;
  fill(tmp, body, restrictToOwner);
  return tmp;
}

/** Creates `tmp`, runs `first` while it is still empty, writes `body` and flushes it to disk. Leaves nothing behind when it fails. */
function fill(tmp: string, body: string | Uint8Array, first: (tmp: string) => void = () => {}) {
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      first(tmp);
      const data = typeof body === "string" ? Buffer.from(body, "utf8") : body;
      for (let at = 0; at < data.length; ) at += writeSync(fd, data, at, data.length - at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Writes `body` to `path`, private to this account, through stagePrivateFile and a rename. With `exclusive`, an
 * existing `path` is an error (EEXIST) instead of being replaced.
 */
export function writePrivateFile(path: string, body: string | Uint8Array, { exclusive = false } = {}) {
  const tmp = stagePrivateFile(path, body);
  try {
    if (exclusive) {
      // A hard link fails if `path` exists, so two writers can't both win.
      linkSync(tmp, path);
      rmSync(tmp, { force: true });
    } else renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The folders this process has made private for replacePrivateFile. */
const scratch = new Set<string>();

/**
 * writePrivateFile for a file that is written often, such as the account file. Setting an ACL takes about 60 ms, and
 * this process relays live video meanwhile, so on Windows it is set once, on a folder beside the file (`<path>.tmp`):
 * each new version is created there, private by inheritance, and keeps that when it is renamed into place.
 */
export function replacePrivateFile(path: string, body: string | Uint8Array) {
  if (process.platform !== "win32") return writePrivateFile(path, body);
  refuseLink(path);
  const folder = path + ".tmp";
  if (!scratch.has(folder) || !existsSync(folder)) {
    privateDir(folder);
    scratch.add(folder);
  }
  refuseLink(folder);
  const tmp = join(folder, randomBytes(8).toString("hex"));
  fill(tmp, body);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
