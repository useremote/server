// Finds the web addresses that already lead to this server's local address (docs/configuration.md#your-own-domain).
//
// - Tunnels on this computer say where they send requests: cloudflared on its local metrics address (also for tunnels
//   set up on Cloudflare's site), and Tailscale through `tailscale serve status`.
// - Any other proxy shows when it passes a request on: the server notes the name it came for.
//
// A link found here is only offered. It counts once someone chooses it and it passes the check in domain-check.ts,
// because whoever can send a request through a proxy can also put any name in it. Those names have their own short list,
// so made-up ones never push out what a tunnel named or someone connected.
//
// links.json keeps what was found before, so a tunnel that is off now still shows, and what someone deleted.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { system32, writePrivateFile } from "./private-files.ts";
import { checkPublicUrl, isLoopbackHost } from "./server-config.ts";
import { FORWARDING } from "./setup-secret.ts";

/**
 * `sure`: a tunnel's own settings name this server. Otherwise a request that came through is all there is.
 * `insecure`: it leads here over plain http only, so `origin` doesn't open. `serve` is an https port Tailscale has free.
 */
export type Found = { origin: string; by: string; sure: boolean; insecure?: string; serve?: number };
/** `detected`: it leads here now, as far as can be told. Otherwise it did before. */
export type Link = Found & { detected: boolean };

const FILE = "links-seen.json", KNOWN_FILE = "links.json";
const DAY = 24 * 60 * 60_000;
const KEEP = 5, KEEP_MS = 90 * DAY, RECENT_MS = 7 * DAY, WRITE_EVERY_MS = 10_000;
const KEEP_KNOWN = 20, KEEP_HIDDEN = 50;

/** https://<name>, for a full domain name. Null for wildcards, addresses and anything else. */
export function linkOrigin(name: string): string | null {
  if (!/^(?=.{4,253}(?::\d+)?$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{1,5})?$/i.test(name)) return null;
  try { return checkPublicUrl("https://" + name); } catch { return null; }
}

/** Whether a proxy's target is this server. */
export function pointsHere(target: string, port: number): boolean {
  try {
    const u = new URL(target);
    // The port takes both (one-port.ts). Tailscale writes https+insecure for a certificate it isn't to check.
    const standard = { "http:": 80, "https:": 443, "https+insecure:": 443 }[u.protocol];
    return !!standard && Number(u.port || standard) === port && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch { return false; }
}

type Ingress = { config?: { ingress?: { hostname?: string; path?: unknown; service?: string }[] } };
export function cloudflareLinks(config: unknown, port: number): Found[] {
  const rules = (config as Ingress | null)?.config?.ingress;
  return (Array.isArray(rules) ? rules : [])
    .filter((r) => !r.path && typeof r.service === "string" && pointsHere(r.service, port))
    .map((r) => linkOrigin(String(r.hostname ?? "")))
    .filter((o) => o !== null)
    .map((origin) => ({ origin, by: "Cloudflare Tunnel", sure: true }));
}

type Serve = {
  /** By "name:port", for http and https alike. Only TCP says which of the two a port speaks. */
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  TCP?: Record<string, { HTTPS?: boolean; HTTP?: boolean; TCPForward?: string }>;
  /** The names anyone on the internet can open. The others are for the person's own devices. */
  AllowFunnel?: Record<string, boolean>;
  /** The same again, for each `tailscale serve` that runs in a terminal. */
  Foreground?: Record<string, Serve>;
};
export function tailscaleLinks(status: unknown, port: number): Found[] {
  const main = (status && typeof status === "object" ? status : {}) as Serve;
  const all = [main, ...Object.values(main.Foreground ?? {})];
  const used = new Set(all.flatMap((s) => Object.keys(s?.TCP ?? {})).map(Number));
  const serve = [443, 8443, 10000].find((p) => !used.has(p)) ?? 8444;
  const found = all.flatMap((s) => Object.entries(s?.Web ?? {})
    .filter(([, site]) => pointsHere(site?.Handlers?.["/"]?.Proxy ?? "", port))
    .flatMap(([host]): Found[] => {
      const origin = linkOrigin(host.replace(/:443$/, ""));
      if (!origin) return [];
      const by = s.AllowFunnel?.[host] ? "Tailscale Funnel" : "Tailscale";
      const plain = s.TCP?.[host.slice(host.lastIndexOf(":") + 1)];
      return [{ origin, by, sure: true, ...(plain && !plain.HTTPS ? { insecure: "http://" + host.replace(/:80$/, ""), serve } : {}) }];
    }));
  // Beside an https address of the same name, the http one has nothing to add.
  const name = (l: Found) => new URL(l.origin).hostname;
  return found.filter((l) => !l.insecure || !found.some((o) => !o.insecure && name(o) === name(l)));
}

const run = (file: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(file, args, { timeout: 4000, windowsHide: true, maxBuffer: 4 << 20 }, (e, out) => resolve(e ? "" : out));
});

/** Loopback ports the cloudflared processes listen on. Elsewhere than on Windows, the ones it picks by itself. */
async function tunnelPorts(): Promise<number[]> {
  if (process.platform !== "win32") return [20241, 20242, 20243, 20244, 20245];
  const tasks = await run(system32("tasklist.exe"), ["/FI", "IMAGENAME eq cloudflared.exe", "/FO", "CSV", "/NH"]);
  const pids = new Set([...tasks.matchAll(/^"cloudflared\.exe","(\d+)"/gim)].map((m) => m[1]));
  if (!pids.size) return [];
  const table = await run(system32("netstat.exe"), ["-ano", "-p", "TCP"]);
  // A listener is the row with no other end. Its state is a translated word.
  return [...table.matchAll(/^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$/gim)].filter((m) => pids.has(m[2])).map((m) => Number(m[1])).slice(0, 10);
}

async function cloudflare(port: number): Promise<Found[]> {
  const found = await Promise.all((await tunnelPorts()).map(async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/config`, { signal: AbortSignal.timeout(1500), redirect: "error" });
      return r.ok ? cloudflareLinks(await r.json(), port) : [];
    } catch { return []; }
  }));
  return found.flat();
}

async function tailscale(port: number): Promise<Found[]> {
  const exe = (process.platform === "win32" ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
    : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]).find((p) => existsSync(p));
  if (!exe) return [];
  try { return tailscaleLinks(JSON.parse(await run(exe, ["serve", "status", "--json"])), port); } catch { return []; }
}

function seen(dataDir: string, now: number): Record<string, number> {
  try {
    const all = Object.entries(JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as Record<string, unknown>);
    return Object.fromEntries(all.filter((e): e is [string, number] => typeof e[1] === "number" && now - e[1] < KEEP_MS && linkOrigin(e[0]) !== null));
  } catch { return {}; }
}

let wrote = 0;
/** The server's side: a request a proxy on this computer passed on, for a name this server doesn't go by yet. */
export function noteLink(req: IncomingMessage, dataDir: string, known: string, now = Date.now()) {
  if (now - wrote < WRITE_EVERY_MS || !isLoopbackHost(req.socket.remoteAddress ?? "") || !FORWARDING.some((h) => req.headers[h] !== undefined)) return;
  const name = [req.headers["x-forwarded-host"], req.headers.host].map((h) => String(h ?? "").toLowerCase()).find((h) => linkOrigin(h));
  if (!name || linkOrigin(name) === known) return;
  const all = seen(dataDir, now);
  if (now - (all[name] ?? 0) < 60 * 60_000) return;
  wrote = now;
  const next = Object.entries({ ...all, [name]: now }).sort((a, b) => b[1] - a[1]).slice(0, KEEP);
  try { writePrivateFile(join(dataDir, FILE), JSON.stringify(Object.fromEntries(next))); } catch {}
}

type Known = { found: { origin: string; by: string }[]; hidden: string[] };
function known(dataDir: string): Known {
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const own = (o: unknown): o is string => typeof o === "string" && o.startsWith("https://") && linkOrigin(o.slice(8)) === o;
  try {
    const k = JSON.parse(readFileSync(join(dataDir, KNOWN_FILE), "utf8")) as { found?: unknown; hidden?: unknown };
    return {
      found: (list(k.found) as { origin?: unknown; by?: unknown }[]).filter((l) => own(l?.origin)).map((l) => ({ origin: l.origin as string, by: typeof l.by === "string" ? l.by : "" })),
      hidden: list(k.hidden).filter(own),
    };
  } catch { return { found: [], hidden: [] }; }
}

/** Writes links.json when it changed. The newest come first and stay. */
function keep(dataDir: string, before: Known, next: Known) {
  const now = { found: next.found.slice(0, KEEP_KNOWN), hidden: next.hidden.slice(0, KEEP_HIDDEN) };
  if (JSON.stringify(now) !== JSON.stringify(before)) writePrivateFile(join(dataDir, KNOWN_FILE), JSON.stringify(now));
}

const scan = async (port: number) => (await Promise.all([cloudflare(port), tailscale(port)])).flat();

/**
 * What leads here now, then what did before, without what someone deleted. `refresh` brings deleted ones back when they
 * still lead here.
 */
export async function findLinks(dataDir: string, port: number, { now = Date.now(), refresh = false, look = scan }: { now?: number; refresh?: boolean; look?: (port: number) => Promise<Found[]> } = {}): Promise<Link[]> {
  const current = await look(port);
  const before = known(dataDir);
  const hidden = refresh ? [] : before.hidden;
  const tunnels = current.filter((l, i) => !hidden.includes(l.origin) && current.findIndex((o) => o.origin === l.origin) === i);
  const fresh = tunnels.filter((l) => !l.insecure && before.found.find((k) => k.origin === l.origin)?.by !== l.by).map(({ origin, by }) => ({ origin, by }));
  const found = [...fresh, ...before.found.filter((k) => !fresh.some((l) => l.origin === k.origin))]
    // One that opens over plain http only was never an address to come back to.
    .filter((k) => !current.some((l) => l.insecure && l.origin === k.origin));
  try { keep(dataDir, before, { found, hidden }); } catch { /* Only a list to choose from. */ }
  const requests = Object.entries(seen(dataDir, now)).map(([name, at]) => ({ origin: linkOrigin(name)!, by: "", sure: false, detected: now - at < RECENT_MS }));
  const all: Link[] = [
    ...tunnels.map((l) => ({ ...l, detected: true })), ...requests.filter((l) => l.detected),
    ...found.map((l) => ({ ...l, sure: false, detected: false })), ...requests,
  ];
  return all.filter((l, i) => !hidden.includes(l.origin) && all.findIndex((o) => o.origin === l.origin) === i);
}

/** Keeps an address someone connected in the list, also after it is disconnected. */
export function rememberLink(dataDir: string, origin: string) {
  const before = known(dataDir);
  if (linkOrigin(origin.slice(8)) !== origin) return;
  const found = before.found.some((l) => l.origin === origin) ? before.found : [{ origin, by: "" }, ...before.found];
  keep(dataDir, before, { found, hidden: before.hidden.filter((o) => o !== origin) });
}

/** Deletes an address from the list. It stays away until `findLinks` refreshes. */
export function forgetLink(dataDir: string, origin: string) {
  const before = known(dataDir), requests = seen(dataDir, Date.now());
  const others = Object.entries(requests).filter(([name]) => linkOrigin(name) !== origin);
  if (others.length !== Object.keys(requests).length) writePrivateFile(join(dataDir, FILE), JSON.stringify(Object.fromEntries(others)));
  keep(dataDir, before, { found: before.found.filter((l) => l.origin !== origin), hidden: [origin, ...before.hidden.filter((o) => o !== origin)] });
}
