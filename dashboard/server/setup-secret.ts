// The setup code: who may create the Owner while there is none.
//
// Until the Owner exists, anyone who can reach the dashboard could create it. On this computer only (local mode) that is
// whoever sits at it, but on a home network or behind a proxy it could be anyone there. So creating the Owner needs a
// one-time code generated here: 160 random bits, kept in <data>/setup-secret private to this account (private-files.ts)
// and deleted once the Owner exists.
// - The Remote Server app and `remote-server status/setup` read it and open the dashboard with it in the URL fragment
//   (#setup=...), which browsers never send to the server or write to its logs. The sign-in page asks for it otherwise.
// - It isn't needed from this computer itself in local mode: a loopback client on a loopback listener, with an origin
//   on localhost, no proxy trusted and no forwarding header. A proxy or tunnel on this computer also connects from
//   loopback, which is why any of those turns the exemption off; a forwarded "loopback" is never believed.
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { refuseLink, writePrivateFile } from "./private-files.ts";
import { isLoopbackHost } from "./server-config.ts";

export const SETUP_FILE = "setup-secret";
export const setupSecretPath = (dataDir: string) => join(dataDir, SETUP_FILE);

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32: no I, L, O or U.

/** 20 random bytes as 32 base32 characters in groups of four, easy to read out and type. */
export function newSetupCode(): string {
  const bytes = randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g)!.join("-");
}

/** A typed or pasted code in its stored form: upper case, no spaces or dashes, look-alike letters mapped. */
export function normalizeSetupCode(code: unknown): string {
  if (typeof code !== "string" || code.length > 200) return "";
  const plain = code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{32}$/.test(plain) ? plain : "";
}

const format = (plain: string) => plain.match(/.{4}/g)!.join("-");

/** The current code, or null when there is none (or the file isn't one). */
export function readSetupSecret(dataDir: string): string | null {
  const path = setupSecretPath(dataDir);
  try {
    refuseLink(path);
    const plain = normalizeSetupCode(readFileSync(path, "utf8").trim());
    return plain ? format(plain) : null;
  } catch {
    return null;
  }
}

/** The code, made now if there is none. Safe to call from the server and the CLI at once: the first to write wins. */
export function ensureSetupSecret(dataDir: string): string {
  const existing = readSetupSecret(dataDir);
  if (existing) return existing;
  const path = setupSecretPath(dataDir);
  // A file that isn't a valid code (damaged, or left half-written) is replaced.
  rmSync(path, { force: true });
  const code = newSetupCode();
  // The app asks for the status before anything else has made the folder.
  mkdirSync(dataDir, { recursive: true });
  try {
    writePrivateFile(path, code + "\n", { exclusive: true });
    return code;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const theirs = readSetupSecret(dataDir);
    if (!theirs) throw e;
    return theirs;
  }
}

/** Deletes the code once the Owner exists. */
export function clearSetupSecret(dataDir: string) {
  rmSync(setupSecretPath(dataDir), { force: true });
}

/** Whether `given` is the current code, compared in constant time. */
export function setupSecretMatches(dataDir: string, given: unknown): boolean {
  const stored = readSetupSecret(dataDir);
  const typed = normalizeSetupCode(given);
  if (!stored || !typed) return false;
  const a = createHash("sha256").update(normalizeSetupCode(stored)).digest();
  const b = createHash("sha256").update(typed).digest();
  return timingSafeEqual(a, b);
}

export const FORWARDING = ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-client-ip", "x-forwarded-host", "x-forwarded-proto"];

export type Listener = { host: string; origin: string; trustProxy: boolean };

/**
 * Whether this request may create the Owner without the code: it comes from this computer itself, to a server only
 * this computer can reach, with nothing in between. See the top of this file.
 */
export function trustedLocalSetup(req: IncomingMessage, listener: Listener): boolean {
  if (listener.trustProxy || !isLoopbackHost(listener.host)) return false;
  let origin: URL;
  try {
    origin = new URL(listener.origin);
  } catch {
    return false;
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) return false;
  if (FORWARDING.some((h) => req.headers[h] !== undefined)) return false;
  const local = req.socket.localAddress ?? "";
  const remote = req.socket.remoteAddress ?? "";
  return isLoopbackHost(local) && isLoopbackHost(remote);
}
