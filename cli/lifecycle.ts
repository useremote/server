// Starting, stopping and finding the dashboard server process for the remote-server CLI.
//
// The server runs detached from the CLI (apps/dashboard/server/main.ts under the same Node). Its process id comes from
// the data folder's lock file (data-dir.ts lockDataDir), not a second pid file: the lock is the one record that a
// server holds the folder. While it runs it also writes server-status.json (managed.ts) with its address and load.
// Stopping writes { pid, nonce } into dashboard.stop, the nonce being the random one in the lock (private to this
// account), which the server answers by closing cleanly. After STOP_GRACE_MS the CLI ends it by force (TerminateProcess
// on Windows, SIGTERM then SIGKILL elsewhere), but only once it has checked that the process with that pid is still
// this server: started when the lock says (within START_SLACK_MS) and running the entry the lock names. A pid reused by
// another program after a crash is never ended.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK_FILE, LOCK_STALE_MS } from "../../dashboard/server/data-dir.ts";
import { EXIT_FILE, LOG_FILE, START_LOG, STATUS_FILE, STOP_FILE, stopRequested, type Exit, type Status } from "../../dashboard/server/managed.ts";
import { tryListen, portOwner } from "../../dashboard/server/diagnostics.ts";
import { isHomeAddress, lanAddresses, primaryLanAddress, readSettings, resolveNetwork, writeSettings } from "../../dashboard/server/server-config.ts";
import { maintenanceHolder } from "../../dashboard/server/maintenance.ts";
import { writePrivateFile } from "../../dashboard/server/private-files.ts";

const here = dirname(fileURLToPath(import.meta.url));
/** The dashboard server's entry point. A packaged build sets REMOTE_SERVER_MAIN. */
export const serverMain = () => resolve(process.env.REMOTE_SERVER_MAIN || join(here, "..", "..", "dashboard", "server", "main.ts"));
export const START_TIMEOUT_MS = 30_000;
export const STOP_GRACE_MS = 10_000;

export class CliError extends Error {}

export type Paths = { authFile: string; dataDir: string };

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Holder = { pid: number; startedAt: string; nonce: string; processStartedAt: number | null; entry: string };

type Lock = { holder: Partial<Holder> & { host?: string }; modified: number };

function readLock(dataDir: string): Lock | null {
  const file = join(dataDir, LOCK_FILE);
  try {
    const modified = statSync(file).mtimeMs;
    const holder = readJson<Lock["holder"]>(file);
    return holder && { holder, modified };
  } catch {
    return null;
  }
}

type LockFacts = { lock: Lock | null; now: number; host: string; living: boolean };

function liveHolder({ lock, now, host, living }: LockFacts): Holder | null {
  if (!lock || now - lock.modified > LOCK_STALE_MS || !living) return null;
  const h = lock.holder;
  if (h.host !== host || typeof h.pid !== "number" || !Number.isInteger(h.pid) || h.pid <= 0 || h.pid > 0xffffffff) return null;
  return {
    pid: h.pid, startedAt: typeof h.startedAt === "string" ? h.startedAt : "", nonce: typeof h.nonce === "string" ? h.nonce : "",
    processStartedAt: typeof h.processStartedAt === "number" ? h.processStartedAt : null, entry: typeof h.entry === "string" ? h.entry : "",
  };
}

function lockFacts(dataDir: string) {
  const lock = readLock(dataDir);
  const pid = lock?.holder.pid;
  return { lock, now: Date.now(), host: hostname(), living: typeof pid === "number" && pid > 0 && alive(pid) };
}

export function lockHolder(dataDir: string): Holder | null {
  return liveHolder(lockFacts(dataDir));
}

/** How far the process start the lock records may be from the one the system reports. */
export const START_SLACK_MS = 5_000;

export type ProcessInfo = { startedAt: number; command: string };

/** ps's elapsed time, [[dd-]hh:]mm:ss, in seconds. Exported for tests. */
export function parseElapsed(text: string): number | null {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** When a process started and its command line, from the system, or null when it can't be read. */
export function processInfo(pid: number): ProcessInfo | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") {
      const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { ConvertTo-Json -Compress @{ start = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); cmd = [string]$p.CommandLine } }`;
      const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (!out) return null;
      const j = JSON.parse(out) as { start?: unknown; cmd?: unknown };
      return typeof j.start === "number" ? { startedAt: j.start, command: typeof j.cmd === "string" ? j.cmd : "" } : null;
    }
    const out = execFileSync("ps", ["-o", "etime=", "-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /^(\S+)\s+(.*)$/s.exec(out);
    const elapsed = m ? parseElapsed(m[1]!) : null;
    return elapsed === null ? null : { startedAt: Date.now() - elapsed * 1000, command: m![2]! };
  } catch {
    return null;
  }
}

const norm = (p: string) => (process.platform === "win32" ? p.replace(/\//g, "\\").toLowerCase() : p);

/**
 * Whether the live process `info` is the server the lock describes. Exported for tests. Both the start time and the
 * entry must match; a lock from an older server without them is never matched, so it is never ended by force.
 */
export function sameServer(lock: Pick<Holder, "processStartedAt" | "entry">, info: ProcessInfo | null, slack = START_SLACK_MS): boolean {
  if (!info || lock.processStartedAt === null || !lock.entry) return false;
  // ps reports whole seconds, so allow one more.
  if (Math.abs(info.startedAt - lock.processStartedAt) > slack + (process.platform === "win32" ? 0 : 1000)) return false;
  return norm(info.command).includes(norm(lock.entry));
}

/** The lock file's holder on another computer (a shared folder), for a clear refusal. */
export function foreignHolder(dataDir: string): string {
  const lock = readLock(dataDir);
  const host = lock?.holder.host;
  return lock && typeof host === "string" && host !== hostname() && Date.now() - lock.modified <= LOCK_STALE_MS ? host : "";
}

export const STATUS_STALE_MS = 30_000;

function recentStatus(status: Status | null, pid: number, now: number): Status | null {
  if (!status || status.pid !== pid || now - Date.parse(status.updatedAt) > STATUS_STALE_MS) return null;
  return status;
}

export type State = {
  state: "running" | "starting" | "stopped";
  pid: number | null;
  startedAt: string | null;
  status: Status | null;
  /** Stopped without being asked: it exited on its own, or a status file outlived its process. */
  crashed?: boolean;
};

/** When this computer last started, so records from before a restart or sign-out aren't taken for crashes. */
export const bootedAt = () => Date.now() - uptime() * 1000;

export type Crash = { pid: number; at: string; code: number | null; kind: "exited" | "ended" };

/**
 * How a stopped server ended without being asked, or null: its exit record says nobody asked (whatever the code), or a
 * status file outlived a process that died since the computer started. A stop someone asked for is never a crash, and
 * neither is anything from before the last restart. Exported for tests.
 */
export function crashOf(exit: Partial<Exit> | null, leftover: Partial<Status> | null, booted = bootedAt(), isAlive = alive): Crash | null {
  const since = (at: unknown) => typeof at === "string" && Date.parse(at) >= booted;
  if (leftover && typeof leftover.pid === "number" && exit?.pid !== leftover.pid && !isAlive(leftover.pid) && since(leftover.updatedAt)) {
    return { pid: leftover.pid, at: leftover.updatedAt!, code: null, kind: "ended" };
  }
  if (exit && typeof exit.pid === "number" && exit.requested !== true && since(exit.at)) {
    return { pid: exit.pid, at: exit.at!, code: typeof exit.code === "number" ? exit.code : null, kind: "exited" };
  }
  return null;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** The crash the files in `dataDir` show now, for a stopped server. */
export function currentCrash(dataDir: string, report = readJson<Status>(join(dataDir, STATUS_FILE))): Crash | null {
  // A forced stop can leave the report behind before the CLI records the requested exit.
  if (report && existsSync(join(dataDir, STOP_FILE))) {
    const holder = readLock(dataDir)?.holder;
    if (holder?.nonce && holder.pid === report.pid && stopRequested(join(dataDir, STOP_FILE), report.pid, holder.nonce)) return null;
  }
  return crashOf(readJson<Exit>(join(dataDir, EXIT_FILE)), report);
}

/** The last crash: the current one, or the one kept by the start that answered it. */
export function lastCrash(dataDir: string): Crash | null {
  return currentCrash(dataDir) ?? readJson<Crash>(join(dataDir, LAST_CRASH_FILE));
}

export const LAST_CRASH_FILE = "server-last-crash.json";

/** Records that the CLI ended process `pid`, so it isn't taken for a crash. */
export function recordRequestedExit(dataDir: string, pid: number) {
  try {
    writePrivateFile(join(dataDir, EXIT_FILE), JSON.stringify({ pid, at: new Date().toISOString(), code: -1, requested: true } satisfies Exit));
  } catch {}
}

export function stateOf(facts: LockFacts & { report: Status | null }): State {
  const holder = liveHolder(facts);
  if (!holder) return { state: "stopped", pid: null, startedAt: null, status: null };
  const status = recentStatus(facts.report, holder.pid, facts.now);
  return { state: status ? "running" : "starting", pid: holder.pid, startedAt: status?.startedAt ?? holder.startedAt, status };
}

export function serverState(dataDir: string): State {
  const facts = { ...lockFacts(dataDir), report: readJson<Status>(join(dataDir, STATUS_FILE)) };
  const state = stateOf(facts);
  if (state.state === "stopped") state.crashed = !!currentCrash(dataDir, facts.report);
  return state;
}

function tail(file: string, lines = 20) {
  try {
    return readFileSync(file, "utf8").trim().split(/\r?\n/).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** The first port from `from` up that every host can listen on, or `from` when none of the next 20 can. */
export async function freePort(from: number, hosts: string[]): Promise<number> {
  for (let port = from; port < from + 20 && port <= 65535; port++) {
    const busy = await Promise.all(hosts.map((h) => tryListen(port, h)));
    // EACCES is how Windows refuses a port it has reserved.
    if (!busy.some((e) => e === "EADDRINUSE" || e === "EACCES")) return port;
  }
  return from;
}

/**
 * The saved home network address, or "" (pick at start) when this computer no longer has it and has another private
 * one, so a new address from the router doesn't keep the server from starting.
 */
export function followedAddress(saved: string, here: string[], primary: string | null): string {
  return saved && !here.includes(saved) && primary && isHomeAddress(primary) ? "" : saved;
}

export const ADDRESS_FILE = "address.json";
export type Address = { current: string; previous: string | null };

export const readAddress = (dataDir: string) => readJson<Address>(join(dataDir, ADDRESS_FILE));

/** The address record after serving on `host`: what it was before, until that is seen or comes back. */
export function nextAddress(known: Address | null, host: string): Address | null {
  if (host === "localhost" || known?.current === host) return known;
  const previous = known ? known.previous ?? known.current : null;
  return { current: host, previous: previous === host ? null : previous };
}

function noteAddress(dataDir: string, origin: string) {
  const known = readAddress(dataDir);
  const next = nextAddress(known, new URL(origin).hostname);
  if (next && next !== known) writePrivateFile(join(dataDir, ADDRESS_FILE), JSON.stringify(next));
}

/**
 * Written by the Remote Server app on Force Quit (apps/server/desktop/src/quit.rs). A command that began before it, such
 * as a restore or a domain change, finishes its work but no longer starts the server. Commands that begin later may.
 */
export const QUIT_FILE = "app.quit";
export function quitSince(dataDir: string, began = performance.timeOrigin): boolean {
  try {
    return statSync(join(dataDir, QUIT_FILE)).mtimeMs > began;
  } catch {
    return false;
  }
}

/** Starts the server in the background and waits until it serves. Returns its status. */
export async function startServer(paths: Paths, env: NodeJS.ProcessEnv = process.env): Promise<{ already: boolean; status: Status }> {
  const current = serverState(paths.dataDir);
  if (current.state !== "stopped") {
    const status = current.status ?? (await waitForStatus(paths.dataDir, current.pid!, null));
    return { already: true, status };
  }
  const other = foreignHolder(paths.dataDir);
  if (other) throw new CliError(`A Remote dashboard on ${other} is using ${paths.dataDir}. Stop it there first.`);
  const busy0 = maintenanceHolder(paths.dataDir);
  if (busy0) throw new CliError(`Remote Server is busy ${busy0.what} (process ${busy0.pid}). Start it when that finishes.`);
  // Refuse a bad server.json here, with its message, rather than in a background process.
  let settings = readSettings(paths.dataDir).settings;
  if (settings.mode === "lan") {
    const lanAddress = followedAddress(settings.lanAddress, lanAddresses(), primaryLanAddress());
    if (lanAddress !== settings.lanAddress) settings = writeSettings(paths.dataDir, { ...settings, lanAddress });
  }
  const net = resolveNetwork(settings, env);
  const main = serverMain();
  if (!existsSync(main)) throw new CliError(`Can't find the dashboard server at ${main}.`);
  const dist = join(dirname(main), "..", "dist", "index.html");
  if (!existsSync(dist)) throw new CliError(`The dashboard isn't built yet. Run "npm run build" in the Remote folder first.`);
  const busy = await tryListen(net.port, net.host);
  if (busy === "EADDRINUSE") {
    const who = await portOwner(net.port);
    throw new CliError(`Port ${net.port} is in use by ${who || "another program"}. Close that program, or choose another port in Settings.`);
  }
  rmSync(join(paths.dataDir, STOP_FILE), { force: true });
  // A new start answers an earlier crash but keeps what it was, for status and diagnose. The new server's own records
  // replace the old ones as it runs and stops.
  const crash = currentCrash(paths.dataDir);
  if (crash) try { writePrivateFile(join(paths.dataDir, LAST_CRASH_FILE), JSON.stringify(crash)); } catch {}
  const { mkdirSync } = await import("node:fs");
  mkdirSync(paths.dataDir, { recursive: true });
  const startLog = join(paths.dataDir, START_LOG);
  const err = openSync(startLog, "w", 0o600);
  let exited: number | null = null;
  try {
    if (quitSince(paths.dataDir)) throw new CliError("Remote Server was closed with Force Quit, so it wasn't started.");
    const child = spawn(process.execPath, [main], {
      cwd: dirname(main),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", err],
      env: { ...env, REMOTE_AUTH_FILE: paths.authFile, REMOTE_LOG_FILE: join(paths.dataDir, LOG_FILE), REMOTE_MANAGED: "1", NODE_TEST_CONTEXT: "" },
    });
    child.once("exit", (code) => (exited = code ?? 1));
    child.unref();
    const status = await waitForStatus(paths.dataDir, child.pid!, () => exited, startLog);
    if (settings.mode === "lan") noteAddress(paths.dataDir, status.origin);
    return { already: false, status };
  } finally {
    closeSync(err);
  }
}

async function waitForStatus(dataDir: string, pid: number, exited: (() => number | null) | null, startLog = join(dataDir, START_LOG)): Promise<Status> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const status = recentStatus(readJson<Status>(join(dataDir, STATUS_FILE)), pid, Date.now());
    if (status) return status;
    if ((exited && exited() !== null) || !alive(pid)) {
      const why = tail(startLog) || tail(join(dataDir, LOG_FILE), 5);
      throw new CliError(`Remote Server stopped while starting.${why ? `\n${why}` : ""}`);
    }
    await pause(200);
  }
  throw new CliError(`Remote Server didn't finish starting in ${START_TIMEOUT_MS / 1000} seconds. Open Diagnostics to see why.`);
}

/** Stops the server: asks first, then by force once it is sure the process is still the server. Returns false when it wasn't running. */
export async function stopServer(paths: Paths, graceMs = STOP_GRACE_MS, identify: (pid: number) => ProcessInfo | null = processInfo): Promise<{ stopped: boolean; forced: boolean; pid: number | null }> {
  const current = serverState(paths.dataDir);
  if (current.state === "stopped") {
    const other = foreignHolder(paths.dataDir);
    if (other) throw new CliError(`The server using ${paths.dataDir} runs on ${other}. Stop it there.`);
    return { stopped: false, forced: false, pid: null };
  }
  const pid = current.pid!;
  const holder = lockHolder(paths.dataDir);
  const stopFile = join(paths.dataDir, STOP_FILE);
  if (holder?.pid === pid && holder.nonce) writePrivateFile(stopFile, JSON.stringify({ pid, nonce: holder.nonce }));
  const gone = async (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!alive(pid)) return true;
      await pause(100);
    }
    return !alive(pid);
  };
  let forced = false;
  if (!(await gone(graceMs))) {
    // The pid may belong to another program by now (the server crashed and the system reused it): check first.
    if (!holder || !sameServer(holder, identify(pid))) {
      rmSync(stopFile, { force: true });
      throw new CliError(`Process ${pid} didn't stop when asked, and Remote can't confirm it is still Remote Server, so it wasn't ended. If it is, end it in Task Manager; otherwise the lock is released ${LOCK_STALE_MS / 1000} seconds after it was last active.`);
    }
    forced = true;
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
    // Five seconds on, the pid may have a new owner, so the check is made again.
    if (!(await gone(5000)) && sameServer(holder, identify(pid))) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    const left = (await gone(5000)) ? null : { now: identify(pid) };
    if (left && (!left.now || sameServer(holder, left.now))) throw new CliError(`Process ${pid} didn't stop. End it in Task Manager.`);
  }
  // Keep the request visible until the exit record replaces it.
  if (forced) recordRequestedExit(paths.dataDir, pid);
  rmSync(stopFile, { force: true });
  try {
    const s = JSON.parse(readFileSync(join(paths.dataDir, STATUS_FILE), "utf8")) as { pid?: number };
    if (s.pid === pid) rmSync(join(paths.dataDir, STATUS_FILE), { force: true });
  } catch {}
  return { stopped: true, forced, pid };
}
