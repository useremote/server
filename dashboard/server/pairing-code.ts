// The pairing code Add device gives out, and the link that carries it (docs/security.md#pairing-and-device-credentials).
//
//   RMT1-<base64url>
//
// The bytes after the prefix are, in order: one flags byte (bit 0: a certificate pin follows; every other bit zero),
// the 16-byte one-time secret, the 32-byte pin when flagged, the dashboard's origin in ASCII, and the first 4 bytes of
// the SHA-256 of everything before them, so a truncated or mistyped code is refused instead of naming another address.
// Remote Connect's src/pairing_code.rs reads the same format; keep them equal.
//
// The secret never crosses the wire: Remote Connect proves it holds it with an HMAC bound to a fresh nonce, the origin and
// the pin, and the dashboard answers with its own HMAC before Remote Connect saves anything.
import { createHash, createHmac } from "node:crypto";
import { isIP } from "node:net";

export const CODE_PREFIX = "RMT1-";
export const SECRET_BYTES = 16;
const PIN_BYTES = 32;
const CHECK_BYTES = 4;
const MAX_ORIGIN = 255;
/** The longest code the format allows: what parsers accept before decoding anything. */
export const MAX_CODE_LENGTH = CODE_PREFIX.length + Math.ceil((1 + SECRET_BYTES + PIN_BYTES + MAX_ORIGIN + CHECK_BYTES) * 4 / 3);

export type PairingCode = { origin: string; secret: Buffer; pin?: string };

const check = (bytes: Buffer) => createHash("sha256").update(bytes).digest().subarray(0, CHECK_BYTES);

export function encodeCode({ origin, secret, pin }: PairingCode) {
  if (secret.length !== SECRET_BYTES) throw new Error("A pairing secret is 16 bytes.");
  if (!origin || origin.length > MAX_ORIGIN || !/^[\x21-\x7e]+$/.test(origin)) throw new Error("Invalid origin for a pairing code.");
  const pinBytes = pin ? Buffer.from(pin, "base64url") : undefined;
  if (pinBytes && (pinBytes.length !== PIN_BYTES || pinBytes.toString("base64url") !== pin)) throw new Error("Invalid certificate pin.");
  const body = Buffer.concat([Buffer.from([pinBytes ? 1 : 0]), secret, pinBytes ?? Buffer.alloc(0), Buffer.from(origin, "ascii")]);
  return CODE_PREFIX + Buffer.concat([body, check(body)]).toString("base64url");
}

/** The parts of a code, or undefined unless it is exactly one well-formed code. No normalization of the origin. */
export function decodeCode(raw: string): PairingCode | undefined {
  if (typeof raw !== "string" || raw.length > MAX_CODE_LENGTH || !raw.startsWith(CODE_PREFIX)) return;
  const text = raw.slice(CODE_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) return;
  const flags = bytes[0];
  if (flags === undefined || (flags & ~1) !== 0) return;
  const originAt = 1 + SECRET_BYTES + (flags ? PIN_BYTES : 0);
  if (bytes.length < originAt + 1 + CHECK_BYTES) return;
  const body = bytes.subarray(0, bytes.length - CHECK_BYTES);
  if (!check(body).equals(bytes.subarray(bytes.length - CHECK_BYTES))) return;
  const origin = body.subarray(originAt).toString("latin1");
  if (origin.length > MAX_ORIGIN || !/^[\x21-\x7e]+$/.test(origin)) return;
  return { origin, secret: Buffer.from(body.subarray(1, 1 + SECRET_BYTES)), pin: flags ? body.subarray(1 + SECRET_BYTES, originAt).toString("base64url") : undefined };
}

/** The link Pair on this device opens. Remote Connect's src/deeplink.rs reads it. */
export const pairLink = (code: string) => "remote-host://pair?k=" + code;

const mac = (secret: Buffer, label: string, nonce: string, origin: string, pin: string | undefined) =>
  createHmac("sha256", secret).update(`${label}|${nonce}|${origin}|${pin ?? ""}`).digest("base64url");

/** Sent by Remote Connect: it holds the secret, bound to this connection's nonce, the code's origin and the pin it pinned. */
export const enrollId = (secret: Buffer, nonce: string, origin: string, pin: string | undefined) => mac(secret, "remote-enroll-id-v2", nonce, origin, pin);
/** Sent back with the credential: this server holds the secret too. */
export const enrollProof = (secret: Buffer, nonce: string, origin: string, pin: string | undefined) => mac(secret, "remote-enroll-proof-v2", nonce, origin, pin);

/**
 * Whether Remote Connect may pin this origin's key: https on this network only, as Remote Connect's src/tls.rs `pinnable`
 * decides. A code for any other origin carries no pin, and Remote Connect then needs a certificate Windows trusts.
 */
export function pinnable(origin: string) {
  let url: URL;
  try { url = new URL(origin); } catch { return false; }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128);
  }
  if (isIP(host) === 6) return host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  const name = host.replace(/\.$/, "");
  return !!name && (!name.includes(".") || [".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain"].some(s => name.endsWith(s)));
}
