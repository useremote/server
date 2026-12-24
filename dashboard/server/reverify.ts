import type { IncomingMessage } from "node:http";
import { activity, clientAddress, failedSignIn, failureClient } from "./activity.ts";
import { config } from "./config.ts";
import { cookies, HttpError } from "./http.ts";
import { hashToken, load, requireRevision, identity, ownerUserId, pendingApproval, update, type AuthData, type Verified } from "./store.ts";

type Method = "Password" | "Passkey";

// Limits are kept by account, so one person's mistakes never lock another out. Sign-in and re-verification of an account
// share its password limit. Wrong authenticator codes at sign-in have their own limits by network (checkCodeRate).
// All are rolling windows kept in memory, so a restart clears them.
const WINDOW_MS = 15 * 60_000;
const failures = new Map<string, number[]>();
const checking = new Map<string, number>();
const starts = new Map<string, number[]>();

/** The times under `key` that are still inside the window. A key without any is forgotten. */
function recent(times: Map<string, number[]>, key: string, windowMs: number, now = Date.now()) {
  const list = times.get(key);
  if (!list) return 0;
  while (list.length && list[0]! <= now - windowMs) list.shift();
  if (!list.length) times.delete(key);
  return list.length;
}

function count(times: Map<string, number[]>, key: string, windowMs: number, now = Date.now()) {
  // Accounts and networks that stopped are forgotten, so a map stays as small as its recent entries.
  if (times.size > 1000) for (const k of [...times.keys()]) recent(times, k, windowMs, now);
  const list = times.get(key);
  if (list) list.push(now);
  else times.set(key, [now]);
}

/** Also bound outstanding challenges when the browser never answers them. */
export function checkStart(account: string) {
  if (recent(starts, account, 60_000) >= 10) throw new HttpError(429, "Too many prompts. Wait a minute and try again.");
  count(starts, account, 60_000);
}

/** The most wrong passwords at sign-in for all usernames together, however many are tried. */
export const signInLimit = { failures: 100 };
const SIGN_IN = "sign-in";

const tooMany = (method: Method) => new HttpError(429, method === "Password" ? "Too many wrong passwords. Wait 15 minutes, or sign in with a passkey."
  : "Too many attempts. Wait 15 minutes or use another method.");

/**
 * Checks an account's limit and holds a place in it while a slow check (scrypt) runs, so concurrent guesses count
 * before any of them fails. Call the returned function once the outcome is known, after counting any failure.
 */
export function reserve(method: Method, account: string): () => void {
  const key = `${method}:${account}`;
  const held = checking.get(key) ?? 0;
  if (recent(failures, key, WINDOW_MS) + held >= 10) throw tooMany(method);
  checking.set(key, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = checking.get(key)! - 1;
    if (left) checking.set(key, left);
    else checking.delete(key);
  };
}

/** `reserve` for a password at sign-in, where anyone can try any username: all of them together have a limit too. */
export function reserveSignIn(account: string): () => void {
  const held = checking.get(SIGN_IN) ?? 0;
  if (recent(failures, SIGN_IN, WINDOW_MS) + held >= signInLimit.failures) throw tooMany("Password");
  const release = reserve("Password", account);
  checking.set(SIGN_IN, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    checking.set(SIGN_IN, checking.get(SIGN_IN)! - 1);
    release();
  };
}

/** Counts a wrong password at sign-in against its account (or the unknown name) and all sign-ins together. */
export function countSignInFailure(account: string) {
  countFailure("Password", account);
  count(failures, SIGN_IN, WINDOW_MS);
}

/**
 * Wrong authenticator codes after a correct password, at sign-in (I-5). Counted per network (an IPv4 address or an
 * IPv6 /64, as refused sign-ins are), so someone who has the password can spend only their own network's budget, not
 * lock the owner out of code sign-in everywhere. A higher per-account limit and a global ceiling bound how fast
 * guesses from many networks can go. All are rolling windows kept in memory, so a restart clears them. Passkeys are
 * never limited by them. Re-verification counts wrong codes against Password instead (attempt). Tests lower them.
 */
export const codeLimits = { perNetwork: 10, perAccount: 30, global: 100, windowMs: 15 * 60_000 };
const codeFailures = new Map<string, number[]>();

const codeKeys = (req: IncomingMessage, account: string) => ["network:" + failureClient(clientAddress(req)), "account:" + account, "all"];

/** Refuses a code step or code check while this network, this account or every sign-in together has spent its budget. */
export function checkCodeRate(req: IncomingMessage, account: string) {
  const now = Date.now();
  const [network, owner, all] = codeKeys(req, account).map(key => recent(codeFailures, key, codeLimits.windowMs, now));
  if (network! >= codeLimits.perNetwork || owner! >= codeLimits.perAccount || all! >= codeLimits.global)
    throw new HttpError(429, "Too many wrong authenticator codes. Wait 15 minutes, or sign in with a passkey.");
}

/** Counts a wrong code against its network, its account and the global ceiling, and records it. */
export function recordCodeFailure(req: IncomingMessage, owner: string, account: string, who: string) {
  const now = Date.now();
  for (const key of codeKeys(req, account)) count(codeFailures, key, codeLimits.windowMs, now);
  failedSignIn(owner, who, "Authenticator code refused", clientAddress(req));
}

/** Counts a failure towards an account's limit without logging it. */
export function countFailure(method: Method, account: string) {
  count(failures, `${method}:${account}`, WINDOW_MS);
}

/** Runs a check for whoever is signed in, against their own limit, and records a refusal under their name. */
export async function attempt<T>(method: Method, req: IncomingMessage, verify: () => Promise<T>): Promise<T> {
  const { owner, person } = signedInPerson(req);
  const release = reserve(method, person.id);
  try {
    return await verify();
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) {
      countFailure(method, person.id);
      failedSignIn(owner, person.username, `${method} re-verification failed`, clientAddress(req));
    }
    throw e;
  } finally {
    release();
  }
}

/** Who is signed in, and the Owner's id for the journal. */
export function signedInPerson(req: IncomingMessage) {
  const d = load();
  const person = identity(cookies(req)[config.sessionCookie], d);
  if (!person || !d.owner) throw new HttpError(401, "Sign in again.");
  return { owner: d.owner.id, person };
}

export function sessionHash(req: IncomingMessage) {
  const token = cookies(req)[config.sessionCookie];
  if (!token) throw new HttpError(401, "Sign in again.");
  return hashToken(token);
}

/** Commit the proof and any credential counter together, without issuing or extending a session. */
export function reverified(req: IncomingMessage, revision: string, method: Method, finish?: (data: AuthData) => void, at = Date.now(), how?: Verified) {
  const token = cookies(req)[config.sessionCookie];
  const owner = update(d => {
    requireRevision(d, revision);
    const who = identity(token, d);
    if (!token || !d.owner || !who || pendingApproval(d, token)) throw new HttpError(401, "Sign in again.");
    finish?.(d);
    d.sessions[hashToken(token)]!.verifiedAt = at;
    if (how) d.sessions[hashToken(token)]!.verifiedWith = how;
    return { id: d.owner.id, name: who.name, person: who.id, primary: who.id === ownerUserId(d) };
  });
  activity(owner.id, owner.name, "Sign-in", owner.primary ? "Owner re-verified" : "Account re-verified", method, "", clientAddress(req), owner.person);
}
