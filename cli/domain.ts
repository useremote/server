// Connecting the user's own domain (docs/configuration.md#your-own-domain). Proxies always reach the server at http://localhost:<port>;
// a domain is an address in front of it, saved only after a request through it reached this very server.
import { readFileSync } from "node:fs";
import { arrived, ask, asking, checkDomain, currentQuestion, CHECK_PATH, forget, noteVerified, type Outcome, type Question } from "../dashboard/server/domain-check.ts";
import { forgetLink, rememberLink } from "../dashboard/server/links.ts";
import { checkPublicUrl, readSettings, resolveNetwork, SettingsError, writeSettings, type ServerSettings } from "../dashboard/server/server-config.ts";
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

type Deps = { check: (origin: string, q: Question, local: string) => Promise<Outcome>; sleep: (ms: number) => Promise<void> };
const real: Deps = { check: checkDomain, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * Checks the domain, then saves it and restarts the server with it. Anything else leaves the settings as they were.
 * `wait` keeps going for someone who opens the check in a browser and signs in on the way.
 */
export async function connectDomain(paths: Paths, typed: string, { wait = false, skipCheck = false } = {}, deps: Deps = real): Promise<Connected> {
  const origin = domainOrigin(typed);
  const before = readSettings(paths.dataDir).settings;
  const local = `http://localhost:${resolveNetwork({ ...before, mode: "local", publicUrl: "", trustProxy: false, lanAddress: "" }, process.env).port}`;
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
      let outcome = await deps.check(origin, q, local);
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
          : { state: "failed", detail: `Nothing reached this server through ${new URL(origin).host}. Point your tunnel or proxy at ${local}, then try again.` };
      }
      if (outcome.state === "failed") throw new CliError(outcome.detail);
      passed = true;
    } finally {
      if (!(signIn && !wait)) forget(paths.dataDir);
      if (!passed && !running && !(signIn && !wait)) await stopServer(paths).catch(() => {});
    }
  }
  const again = serverState(paths.dataDir).state !== "stopped";
  if (again) await stopServer(paths);
  writeSettings(paths.dataDir, next);
  if (!skipCheck) noteVerified(paths.dataDir, origin);
  rememberLink(paths.dataDir, origin);
  if (again) await startServer(paths);
  return { state: "connected", origin, notes: notes(paths, origin) };
}

/** Back to this computer only. */
export async function disconnectDomain(paths: Paths): Promise<{ origin: string }> {
  const before = readSettings(paths.dataDir).settings;
  if (before.mode !== "proxy") throw new CliError("No domain is connected.");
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
  const here = `https://localhost:${resolveNetwork(readSettings(paths.dataDir).settings, process.env).port}`;
  try {
    const d = JSON.parse(readFileSync(paths.authFile, "utf8")) as { owner?: unknown; password?: unknown; passkeys?: unknown[] };
    if (d.owner && !d.password && d.passkeys?.length) out.push(`Your passkeys only work at the address they were made at. Open the dashboard on this computer at ${here}, add a password, then sign in at ${host}.`);
  } catch {}
  return out;
}
