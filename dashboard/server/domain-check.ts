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

export const CHECK_PATH = "/.well-known/remote-server/";
const FILE = "domain-check.json", SEEN = "domain-seen";
/** How long a question is answered: enough to sign in to a page in front. */
export const CHECK_MS = 5 * 60_000;

export type Question = { id: string; answer: string; until: number };

export function ask(dataDir: string, now = Date.now()): Question {
  const q = { id: randomBytes(16).toString("hex"), answer: randomBytes(32).toString("hex"), until: now + CHECK_MS };
  rmSync(join(dataDir, SEEN), { force: true });
  writePrivateFile(join(dataDir, FILE), JSON.stringify(q));
  return q;
}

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
  let q: Question | undefined;
  try { q = JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as Question; } catch {}
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (req.method !== "GET" || !q || !(q.until > Date.now()) || !same(path.slice(CHECK_PATH.length), q.id)) {
    res.statusCode = 404;
    res.end("<!doctype html><title>Remote Server</title><p>This check has ended. Choose Connect in Remote Server again.</p>");
    return true;
  }
  if (!direct) writePrivateFile(join(dataDir, SEEN), q.id);
  res.end(`<!doctype html><title>Remote Server</title><p>This address reaches your Remote Server. You can close this page.</p><!-- ${q.answer} -->`);
  return true;
}

export type Outcome =
  | { state: "connected" }
  /** Something asks people to sign in before this server is reached. Only a browser can go on. */
  | { state: "sign-in"; by: string }
  | { state: "failed"; detail: string };

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Asks the question through the domain. `local` is the address to point a tunnel at, for the messages. */
export async function checkDomain(origin: string, q: Question, local: string, get: Fetch = fetch, sockets: (origin: string) => Promise<boolean> = socketsPass): Promise<Outcome> {
  const name = new URL(origin).host;
  const point = `Point your tunnel or proxy for ${name} at ${local}, then try again.`;
  const failed = (detail: string): Outcome => ({ state: "failed", detail });
  let res: Response, body = "";
  try {
    res = await get(origin + CHECK_PATH + q.id, { redirect: "manual", signal: AbortSignal.timeout(12_000), headers: { accept: "text/html" } });
    body = (await res.text()).slice(0, 20_000);
  } catch (e) {
    const code = String((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name);
    if (/ENOTFOUND|EAI_AGAIN|ENODATA/.test(code)) return failed(`${name} doesn't exist yet. Add it to your domain first, then try again.`);
    if (/CERT|SELF_SIGNED|TLS|SSL|ALTNAME|UNABLE_TO/.test(code)) return failed(`${name} has no valid certificate. Set up https for it in your tunnel or proxy, then try again.`);
    return failed(`${name} didn't answer. Check that your tunnel or proxy is running. ${point}`);
  }
  if (res.status === 200 && body.includes(q.answer)) {
    return await sockets(origin) ? { state: "connected" }
      : failed(`${name} reaches this server but blocks live connections. Turn on WebSockets in your proxy, then try again.`);
  }
  let to: URL | undefined;
  try { to = new URL(res.headers.get("location") ?? "", origin); } catch {}
  if (res.status >= 300 && res.status < 400 && to && to.host !== name)
    return { state: "sign-in", by: to.hostname.endsWith(".cloudflareaccess.com") ? "Cloudflare Access" : to.hostname };
  if (res.status === 401 || res.status === 407 || (res.status === 403 && res.headers.has("www-authenticate"))) return { state: "sign-in", by: name };
  if ([502, 503, 504].includes(res.status) || (res.status >= 520 && res.status <= 530))
    return failed(`${name} answers, but can't reach this server. ${point}`);
  return failed(`${name} opens something else, not this Remote Server. ${point}`);
}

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
      res.on("end", () => resolve(!body.includes("Sign in to Remote first")));
      res.on("error", () => resolve(true));
    });
    req.on("upgrade", (_res, socket) => { socket.destroy(); resolve(true); });
    // What it can't tell is not held against the domain: the page itself was reached.
    req.on("timeout", () => { req.destroy(); resolve(true); });
    req.on("error", () => resolve(true));
    req.end();
  });
}

/** The question still being answered, or a new one, so a check that runs meanwhile doesn't end the other. */
export function currentQuestion(dataDir: string, now = Date.now()): Question {
  try {
    const q = JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as Question;
    if (q.until > now + 30_000 && /^[0-9a-f]{32}$/.test(q.id) && /^[0-9a-f]{64}$/.test(q.answer)) return q;
  } catch {}
  return ask(dataDir, now);
}

const VERIFIED = "domain.json";
/** The domain that last reached this server. Behind a sign-in page the server can't ask again by itself. */
export const noteVerified = (dataDir: string, origin: string) => writePrivateFile(join(dataDir, VERIFIED), JSON.stringify({ origin, at: new Date().toISOString() }));
export function verified(dataDir: string): string | null {
  try { return (JSON.parse(readFileSync(join(dataDir, VERIFIED), "utf8")) as { origin?: string }).origin ?? null; } catch { return null; }
}

/** What to let past a sign-in page in front, so Remote Connect on other computers gets through. They prove who they are there. */
export const HOST_PATHS = "/api/enroll and /api/host*";
