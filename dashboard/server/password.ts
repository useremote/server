// Passwords are hashed with scrypt (N=2^15, r=8, p=1) and a random salt.
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { HttpError } from "./http.ts";

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, { ...options, maxmem: 128 * N * R * 2 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export function checkNewPassword(password: unknown): string {
  if (typeof password !== "string" || [...password].length < 12) throw new HttpError(400, "Use at least 12 characters.");
  if (password.length > 256) throw new HttpError(400, "Use 256 characters or fewer.");
  return password;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), { N: Number(n), r: Number(r), p: Number(p) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Hashing a throwaway password when the username is wrong keeps response times alike. */
export const DUMMY_HASH = await hashPassword(randomBytes(16).toString("hex"));
