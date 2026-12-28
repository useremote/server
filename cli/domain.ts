// Connecting the user's own domain (docs/configuration.md#your-own-domain). Proxies always reach the server at http://localhost:<port>;
// a domain is an address in front of it, saved only after a request through it reached this very server.
import { readFileSync } from "node:fs";
import { arrived, ask, asking, checkDomain, currentQuestion, CHECK_PATH, forget, insecure, noteVerified, probe, verified, type Outcome, type Problem, type Question } from "../dashboard/server/domain-check.ts";
import { helpFor, type Help } from "../dashboard/server/domain-help.ts";
import { findLinks, forgetLink, rememberLink, type Found, type Link } from "../dashboard/server/links.ts";
import { checkPublicUrl, defaultSettings, readSettings, resolveNetwork, SettingsError, writeSettings, type ServerSettings } from "../dashboard/server/server-config.ts";
import { CliError, serverState, startServer, stopServer, type Paths } from "./lifecycle.ts";

/** What people type: "remote.example.com" is as good as "https://remote.example.com/". */
export function domainOrigin(typed: string): string {
  const v = typed.trim();
  try {
    const origin = checkPublicUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : "https://" + v);
    const host = new URL(origin).hostname;
    if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host)) throw new SettingsError("");
    return origin;
  } catch {
    throw new CliError("Enter your domain, such as remote.example.com, with nothing after it.");
  }
}

export type Connected =
  | { state: "connected"; origin: string; notes: string[] }
  | { state: "sign-in"; origin: string; url: string; by: string };

type Deps = { check: (origin: string, q: Question) => Promise<Outcome>; sleep: (ms: number) => Promise<void> };
const real: Deps = { check: checkDomain, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** What a look at an address found. `notes`: what to do before using it. */
export type Checked = { origin: string; used: boolean; notes: string[] } & (
  | { state: "ready" }
  /** `passed`: someone signed in there before and reached this server. */
  | { state: "sign-in"; by: string; passed: boolean }
  | { state: "failed"; problem: Problem; detail: string; help: Help });

const localPort = (s: ServerSettings) => resolveNetwork({ ...s, mode: "local", publicUrl: "", trustProxy: false, lanAddress: "" }, process.env).port;
type Look = { look?: (port: number) => Promise<Found[]> };

/** Whether an address leads to this server now. It changes nothing. */
export async function checkAddress(paths: Paths, typed: string, deps: Pick<Deps, "check"> & Look = real): Promise<Checked> {
  const origin = domainOrigin(typed);
  const { settings } = readSettings(paths.dataDir);
  if (serverState(paths.dataDir).state === "stopped") throw new CliError("Start the server first, so the address has something to reach.");
  const port = localPort(settings);
  const link = (await findLinks(paths.dataDir, port, { look: deps.look })).find((l) => l.origin === origin);
  const about = { origin, used: inUse(paths, origin), notes: notes(paths, origin) };
  if (link?.insecure) return { ...about, ...insecureHere(link, port) };
  const r = await deps.check(origin, probe(paths.dataDir));
  if (r.state === "connected") return { ...about, state: "ready" };
  if (r.state === "sign-in") return { ...about, state: "sign-in", by: r.by, passed: verified(paths.dataDir) === origin };
  return { ...about, ...r, help: helpFor(r.problem, { origin, by: link?.by ?? "", port }) };
}
const insecureHere = (l: Link, port: number) => ({ state: "failed" as const, problem: "http" as const, detail: insecure(new URL(l.insecure!).host), help: helpFor("http", { ...l, port }) });

/** A damaged settings file doesn't hide the addresses. The app says elsewhere what is wrong with it. */
function saved(paths: Paths): ServerSettings {
  try { return readSettings(paths.dataDir).settings; } catch { return defaultSettings(); }
}

/** The addresses that lead here or did, with what is wrong where that is known without asking. */
export async function listAddresses(paths: Paths, { refresh = false, look }: { refresh?: boolean } & Look = {}): Promise<(Link & { problem?: Problem; detail?: string; help?: Help })[]> {
  const settings = saved(paths);
  // Also one that was connected before addresses were remembered.
  if (settings.mode === "proxy") try { rememberLink(paths.dataDir, settings.publicUrl); } catch {}
  const port = localPort(settings);
  return (await findLinks(paths.dataDir, port, { refresh, look })).map((l) => {
    if (!l.insecure) return l;
    const { problem, detail, help } = insecureHere(l, port);
    return { ...l, problem, detail, help };
  });
}

/**
 * Checks the domain, then saves it and restarts the server with it. Anything else leaves the settings as they were, also
 * when the server doesn't start with the new address.
 * `wait` keeps going for someone who opens the check in a browser and signs in on the way.
 */
export async function connectDomain(paths: Paths, typed: string, { wait = false, skipCheck = false } = {}, deps: Deps = real): Promise<Connected> {
  const origin = domainOrigin(typed);
  const before = readSettings(paths.dataDir).settings;
  if (process.env.REMOTE_ORIGIN) throw new CliError("The address is set where the server is started (REMOTE_ORIGIN). Change it there.");
  const running = serverState(paths.dataDir).state !== "stopped";
  const next: ServerSettings = { ...before, mode: "proxy", publicUrl: origin, trustProxy: true, discovery: false, lanAddress: "" };
  let signIn: string | null = null;
  if (!skipCheck) {
    let passed = false;
    try {
      await startServer(paths);
      // Waiting goes on with the address the first try gave out.
      const q = wait ? currentQuestion(paths.dataDir) : ask(paths.dataDir);
      let outcome = await deps.check(origin, q);
      if (outcome.state === "sign-in") {
        signIn = outcome.by;
        const url = origin + CHECK_PATH + q.id;
        if (!wait) return { state: "sign-in", origin, url, by: signIn };
        process.stderr.write(`Open ${url} and sign in.\n`);
        while (Date.now() < q.until && !arrived(paths.dataDir, q)) {
          if (!asking(paths.dataDir, q)) throw new CliError("Cancelled.");
          await deps.sleep(1000);
        }
        outcome = arrived(paths.dataDir, q) ? { state: "connected" }
          : { state: "failed", problem: "other", detail: `Nobody signed in at ${new URL(origin).host} in time, or it opened something else.` };
      }
      if (outcome.state === "failed") throw new CliError(outcome.detail);
      passed = true;
    } finally {
      if (!(signIn && !wait)) forget(paths.dataDir);
      if (!passed && !running && !(signIn && !wait)) await stopServer(paths).catch(() => {});
    }
  }
  // The one in use already was only checked again: nobody is cut off for that.
  if (before.mode === "proxy" && before.publicUrl === origin) {
    if (!skipCheck) noteVerified(paths.dataDir, origin);
    return { state: "connected", origin, notes: notes(paths, origin) };
  }
  const again = serverState(paths.dataDir).state !== "stopped";
  if (again) await stopServer(paths);
  writeSettings(paths.dataDir, next);
  try {
    if (again) await startServer(paths);
  } catch (e) {
    writeSettings(paths.dataDir, before);
    await startServer(paths).catch(() => {});
    throw new CliError(`Remote Server didn't start with ${new URL(origin).host}: ${(e as Error).message}`);
  }
  if (!skipCheck) noteVerified(paths.dataDir, origin);
  rememberLink(paths.dataDir, origin);
  return { state: "connected", origin, notes: notes(paths, origin) };
}

/** Back to this computer only. */
export async function disconnectDomain(paths: Paths): Promise<{ origin: string }> {
  const before = readSettings(paths.dataDir).settings;
  if (before.mode !== "proxy") throw new CliError("No address is in use, so there is nothing to stop.");
  const running = serverState(paths.dataDir).state !== "stopped";
  if (running) await stopServer(paths);
  const saved = writeSettings(paths.dataDir, { ...before, mode: "local", publicUrl: "", trustProxy: false });
  if (running) await startServer(paths);
  return { origin: resolveNetwork(saved, process.env).origin };
}

/** Deletes an address from the list of found ones. One that is in use is disconnected first. */
export async function forgetDomain(paths: Paths, origin: string): Promise<{ origin: string; disconnected: boolean }> {
  const disconnected = inUse(paths, origin);
  if (disconnected) await disconnectDomain(paths);
  forgetLink(paths.dataDir, origin);
  return { origin, disconnected };
}
/** The address someone wants deleted. This computer's own always stays. */
export function forgettable(typed: string): string {
  if (/^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i.test(typed.trim())) throw new CliError("This computer's own address can't be deleted.");
  return domainOrigin(typed);
}
export const inUse = (paths: Paths, origin: string) => {
  const s = readSettings(paths.dataDir).settings;
  return s.mode === "proxy" && s.publicUrl === origin;
};

function notes(paths: Paths, origin: string): string[] {
  const out: string[] = [];
  const host = new URL(origin).host;
  try {
    const d = JSON.parse(readFileSync(paths.authFile, "utf8")) as { owner?: unknown; password?: unknown; passkeys?: unknown[] };
    if (d.owner && !d.password && d.passkeys?.length) out.push(`You have no password, and passkeys only work at the address where you made them. If that isn't ${host}, add a password there first.`);
  } catch {}
  return out;
}
