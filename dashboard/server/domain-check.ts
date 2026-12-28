// Whether a web address really reaches this server. A domain is saved only after that (remote-server domain connect).
//
// The command line writes a short-lived question into the data folder: an id, and an answer nobody else has. It then asks
// for https://<domain>/.well-known/remote-server/<id>. Only the server that owns this data folder can give the answer,
// so another program on the same domain, or a page that echoes its address, never passes.
//
// A sign-in page in front, such as Cloudflare Access, stops the command line. A browser can get through it, so the
// server also notes when the question arrives, and the person opens the same address and signs in.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:https";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "./private-files.ts";
import { step } from "./steps.ts";

export const CHECK_PATH = "/.well-known/remote-server/";
const FILE = "domain-check.json", SEEN = "domain-seen", PROBE = "domain-probe.json";
/** What the server says at an address it doesn't go by (unused-address.ts). */
export const NOT_IN_USE = "This address isn't in use";
/** How long a question is answered: enough to sign in to a page in front. */
export const CHECK_MS = 5 * 60_000;

export type Question = { id: string; answer: string; until: number };

export function ask(dataDir: string, now = Date.now()): Question {
  const q = { id: randomBytes(16).toString("hex"), answer: randomBytes(32).toString("hex"), until: now + CHECK_MS };
  rmSync(join(dataDir, SEEN), { force: true });
  writePrivateFile(join(dataDir, FILE), JSON.stringify(q));
  return q;
}

/**
 * The question for only looking whether an address leads here. It is another one than `ask` gives out, and its arrival
 * isn't noted: a look at the address in use must never finish the check of the one someone is signing in at.
 */
export function probe(dataDir: string, now = Date.now()): Question {
  const kept = read(dataDir, PROBE);
  if (kept && standing(kept, now)) return kept;
  const q = { id: randomBytes(16).toString("hex"), answer: randomBytes(32).toString("hex"), until: now + CHECK_MS };
  writePrivateFile(join(dataDir, PROBE), JSON.stringify(q));
  return q;
}

function read(dataDir: string, file: string): Question | null {
  try { return JSON.parse(readFileSync(join(dataDir, file), "utf8")) as Question; } catch { return null; }
}
/** Whether a kept question is whole and lasts long enough to ask again. */
const standing = (q: Question, now: number) => q.until > now + 30_000 && /^[0-9a-f]{32}$/.test(q.id) && /^[0-9a-f]{64}$/.test(q.answer);

export function forget(dataDir: string) {
  for (const f of [FILE, SEEN]) rmSync(join(dataDir, f), { force: true });
}

/** Whether the question still stands: Cancel takes it away. */
export function asking(dataDir: string, q: Question): boolean {
  try { return (JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as Question).id === q.id; } catch { return false; }
}

/** Whether the question arrived at this server, by any way through its proxy. */
export function arrived(dataDir: string, q: Question): boolean {
  try { return readFileSync(join(dataDir, SEEN), "utf8") === q.id; } catch { return false; }
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The server's side. False when the path isn't this. `direct`: from this computer, past no proxy, which proves nothing. */
export function answerCheck(req: IncomingMessage, res: ServerResponse, path: string, dataDir: string, direct: boolean): boolean {
  if (!path.startsWith(CHECK_PATH)) return false;
  const id = path.slice(CHECK_PATH.length);
  const current = (file: string) => {
    const q = read(dataDir, file);
    return q && q.until > Date.now() && same(id, q.id) ? q : null;
  };
  const asked = current(FILE), q = asked ?? current(PROBE);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (req.method !== "GET" || !q) {
    res.statusCode = 404;
    res.end("<!doctype html><title>Remote Server</title><p>This check has ended. Go back to Remote Server and choose the address again.</p>");
    return true;
  }
  if (asked && !direct) writePrivateFile(join(dataDir, SEEN), q.id);
  res.end(`<!doctype html><title>Remote Server</title><p>This address reaches your Remote Server. You can close this page.</p><!-- ${q.answer} -->`);
  return true;
}

export type Outcome =
  | { state: "connected" }
  /** Something asks people to sign in before this server is reached. Only a browser can go on. */
  | { state: "sign-in"; by: string }
  | { state: "failed"; problem: Problem; detail: string };
/** What is wrong with an address. domain-help.ts has what to do about each. */
export type Problem =
  /** The name isn't known. */ "name" | /** It opens over plain http only. */ "http" | "certificate" | /** No answer. */ "silent"
  | /** The tunnel or proxy answers, and doesn't get through. */ "behind" | /** Something else opens. */ "other"
  | /** WebSockets are blocked. */ "sockets";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Asks the question through the domain. */
export async function checkDomain(origin: string, q: Question, get: Fetch = fetch, sockets: (origin: string) => Promise<boolean> = socketsPass): Promise<Outcome> {
  const name = new URL(origin).host;
  const failed = (problem: Problem, detail: string): Outcome => ({ state: "failed", problem, detail });
  let res: Response, body = "";
  try {
    // The log never says the id, what came back or where a redirect leads.
    res = await step(`GET ${origin}${CHECK_PATH}[one-time code]`, () => get(origin + CHECK_PATH + q.id, { redirect: "manual", signal: AbortSignal.timeout(12_000), headers: { accept: "text/html" } }), (r) => `HTTP ${r.status}`);
    body = (await res.text()).slice(0, 20_000);
  } catch (e) {
    const code = String((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name);
    if (/ENOTFOUND|EAI_AGAIN|ENODATA/.test(code)) return failed("name", `${name} couldn't be found on the internet.`);
    // What answers a TLS handshake with something else speaks plain http.
    if (/WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG|HTTP_REQUEST|EPROTO/.test(code)) return failed("http", insecure(name));
    if (/CERT|SELF_SIGNED|TLS|SSL|ALTNAME|UNABLE_TO/.test(code)) return failed("certificate", `${name} has no valid security certificate, so browsers warn about it or don't open it.`);
    return failed("silent", `${name} didn't answer.`);
  }
  if (res.status === 200 && step("Look for this server's own answer in it", () => body.includes(q.answer), (yes) => (yes ? "found" : "not there"))) {
    return await step(`Open a WebSocket at ${origin}`, () => sockets(origin), (ok) => (ok ? "nothing blocks it" : "blocked")) ? { state: "connected" }
      : failed("sockets", `${name} opens Remote Server, but blocks the live connection it needs (WebSockets).`);
  }
  let to: URL | undefined;
  try { to = new URL(res.headers.get("location") ?? "", origin); } catch {}
  if (res.status >= 300 && res.status < 400 && to && to.host !== name)
    return { state: "sign-in", by: to.hostname.endsWith(".cloudflareaccess.com") ? "Cloudflare Access" : to.hostname };
  if (res.status === 401 || res.status === 407 || (res.status === 403 && res.headers.has("www-authenticate"))) return { state: "sign-in", by: name };
  if ([502, 503, 504].includes(res.status) || (res.status >= 520 && res.status <= 530))
    return failed("behind", `${name} answers, but can't reach Remote Server on this computer.`);
  return failed("other", `${name} opens something else, not this Remote Server.`);
}
export const insecure = (name: string) => `${name} opens without a secure connection (https), which Remote Server needs.`;

/**
 * Whether the way there passes WebSocket upgrades, which every session needs. The server refuses an upgrade without a
 * device with an empty answer. When the upgrade was dropped on the way, the same request gets the API's JSON instead.
 */
function socketsPass(origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(origin + "/api/host", { timeout: 8000, headers: {
      connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"),
    } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { if (body.length < 2000) body += c; });
      res.on("end", () => resolve(!body.includes("Sign in to Remote first") && !body.includes(NOT_IN_USE)));
      res.on("error", () => resolve(true));
    });
    req.on("upgrade", (_res, socket) => { socket.destroy(); resolve(true); });
    // What it can't tell is not held against the domain: the page itself was reached.
    req.on("timeout", () => { req.destroy(); resolve(true); });
    req.on("error", () => resolve(true));
    req.end();
  });
}

/** The question still being answered, or a new one. */
export function currentQuestion(dataDir: string, now = Date.now()): Question {
  const q = read(dataDir, FILE);
  return q && standing(q, now) ? q : ask(dataDir, now);
}

const VERIFIED = "domain.json";
/** The domain that last reached this server. Behind a sign-in page the server can't ask again by itself. */
export const noteVerified = (dataDir: string, origin: string) => writePrivateFile(join(dataDir, VERIFIED), JSON.stringify({ origin, at: new Date().toISOString() }));
export function verified(dataDir: string): string | null {
  try { return (JSON.parse(readFileSync(join(dataDir, VERIFIED), "utf8")) as { origin?: string }).origin ?? null; } catch { return null; }
}
