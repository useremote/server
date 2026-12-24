// Finds the web addresses that already lead to this server's local address (docs/configuration.md#your-own-domain).
//
// - Tunnels on this computer say where they send requests: cloudflared on its local metrics address (also for tunnels
//   set up on Cloudflare's site), and Tailscale through `tailscale serve status`.
// - Any other proxy shows when it passes a request on: the server notes the name it came for.
//
// A link found here is only offered. It counts once someone chooses it and it passes the check in domain-check.ts,
// because whoever can send a request through a proxy can also put any name in it.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { system32, writePrivateFile } from "./private-files.ts";
import { checkPublicUrl, isLoopbackHost } from "./server-config.ts";
import { FORWARDING } from "./setup-secret.ts";

/** `sure`: a tunnel's own settings name this server. Otherwise a request that came through is all there is. */
export type Link = { origin: string; by: string; sure: boolean };

const FILE = "links-seen.json";
const KEEP = 5, KEEP_MS = 7 * 24 * 60 * 60_000, WRITE_EVERY_MS = 10_000;

/** https://<name>, for a full domain name. Null for wildcards, addresses and anything else. */
export function linkOrigin(name: string): string | null {
  if (!/^(?=.{4,253}(?::\d+)?$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{1,5})?$/i.test(name)) return null;
  try { return checkPublicUrl("https://" + name); } catch { return null; }
}

/** Whether a proxy's target is this server. */
export function pointsHere(target: string, port: number): boolean {
  try {
    const u = new URL(target);
    return u.protocol === "http:" && Number(u.port || 80) === port && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch { return false; }
}

type Ingress = { config?: { ingress?: { hostname?: string; path?: unknown; service?: string }[] } };
export function cloudflareLinks(config: unknown, port: number): Link[] {
  const rules = (config as Ingress | null)?.config?.ingress;
  return (Array.isArray(rules) ? rules : [])
    .filter((r) => !r.path && typeof r.service === "string" && pointsHere(r.service, port))
    .map((r) => linkOrigin(String(r.hostname ?? "")))
    .filter((o) => o !== null)
    .map((origin) => ({ origin, by: "Cloudflare Tunnel", sure: true }));
}

type Serve = { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
export function tailscaleLinks(status: unknown, port: number): Link[] {
  return Object.entries((status as Serve | null)?.Web ?? {})
    .filter(([, site]) => pointsHere(site?.Handlers?.["/"]?.Proxy ?? "", port))
    .map(([host]) => linkOrigin(host.replace(/:443$/, "")))
    .filter((o) => o !== null)
    .map((origin) => ({ origin, by: "Tailscale", sure: true }));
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

async function cloudflare(port: number): Promise<Link[]> {
  const found = await Promise.all((await tunnelPorts()).map(async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/config`, { signal: AbortSignal.timeout(1500), redirect: "error" });
      return r.ok ? cloudflareLinks(await r.json(), port) : [];
    } catch { return []; }
  }));
  return found.flat();
}

async function tailscale(port: number): Promise<Link[]> {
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

export async function findLinks(dataDir: string, port: number, now = Date.now()): Promise<Link[]> {
  const noted = Object.keys(seen(dataDir, now)).map((n) => ({ origin: linkOrigin(n)!, by: "", sure: false }));
  const all = [...(await Promise.all([cloudflare(port), tailscale(port)])).flat(), ...noted];
  return all.filter((l, i) => all.findIndex((o) => o.origin === l.origin) === i);
}
