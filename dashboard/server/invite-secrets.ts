// Invitation links and PINs, kept so the Owner or the Admin who made one can copy it again from Users until it is used,
// revoked or expires. They are sealed with AES-256-GCM under a key of their own, in a file beside auth.json
// (auth.json.invite-key, mode 600), so a copy of auth.json or one of its backups alone doesn't reveal them. The sealed
// value is bound to the invitation's digest: it can't be moved to another invitation. The PIN's scrypt hash in auth.json
// is still what checks a PIN; the sealed copy is only ever opened for an authorized copy request (invites.ts).
// Nothing here logs, and nothing here puts a token or PIN in an error message.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";

const VERSION = "v1.";
const KEY_BYTES = 32;

/** The key file for an account file. */
export const inviteKeyFile = (authFile = config.authFile) => authFile + ".invite-key";

let cached: { file: string; key: Buffer } | undefined;

/** Reads the key, making it once (exclusive create, owner-only) when there is none. Undefined when it can't be read. */
function key(create: boolean): Buffer | undefined {
  const file = inviteKeyFile();
  if (cached?.file === file) return cached.key;
  const read = () => {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
    return key.length === KEY_BYTES ? key : undefined;
  };
  try {
    const found = read();
    if (found) cached = { file, key: found };
    return found;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !create) return undefined;
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    const fresh = randomBytes(KEY_BYTES);
    const fd = openSync(file, "wx", 0o600);
    try { writeSync(fd, fresh.toString("base64url") + "\n"); } finally { closeSync(fd); }
    cached = { file, key: fresh };
    return fresh;
  } catch (e) {
    // Another writer made it first: use theirs.
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      try { const found = read(); if (found) cached = { file, key: found }; return found; } catch { return undefined; }
    }
    return undefined;
  }
}

export type InviteSecret = { token: string; pin: string };

const aad = (digest: string) => Buffer.from("remote-invite:" + digest);

/** The link token and PIN, sealed for this invitation. Undefined when no key can be made: the invite then can't be copied later. */
export function sealInvite(digest: string, secret: InviteSecret): string | undefined {
  const k = key(true);
  if (!k) return undefined;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  cipher.setAAD(aad(digest));
  const body = Buffer.concat([cipher.update(JSON.stringify(secret), "utf8"), cipher.final()]);
  return VERSION + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Opens a sealed invitation. Undefined when it was sealed for another invitation, under another key, or changed. */
export function openInvite(digest: string, sealed: string | undefined): InviteSecret | undefined {
  if (!sealed?.startsWith(VERSION)) return undefined;
  const k = key(false);
  if (!k) return undefined;
  try {
    const raw = Buffer.from(sealed.slice(VERSION.length), "base64url");
    if (raw.length < 12 + 16 + 2) return undefined;
    const decipher = createDecipheriv("aes-256-gcm", k, raw.subarray(0, 12));
    decipher.setAAD(aad(digest));
    decipher.setAuthTag(raw.subarray(12, 28));
    const value = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as Partial<InviteSecret>;
    return typeof value.token === "string" && typeof value.pin === "string" ? { token: value.token, pin: value.pin } : undefined;
  } catch {
    return undefined;
  }
}
