#!/usr/bin/env node
// remote-server: runs and looks after Remote Server on this computer. Every action of the Remote Server app calls it
// with --json and reads one JSON object back ({ ok: true, ... } or { ok: false, error }). See docs/commands.md.
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { forget } from "../dashboard/server/domain-check.ts";
import { awayHelp, helpLines } from "../dashboard/server/domain-help.ts";
import { canTrust, localhostTrusted, trustLocalhost, untrustLocalhost } from "../dashboard/server/localhost-certificate.ts";
import { activityFile } from "../dashboard/server/data-dir.ts";
import { authFilePath, dataDirOf, defaultSettings, lanAddresses, localhostOrigin, MODES, primaryLanAddress, readSettings, resolveNetwork, validateSettings, writeSettings, SettingsError, type Mode, type ServerSettings } from "../dashboard/server/server-config.ts";
import { ensureCertificate, inspectCertificate, namesFor } from "../dashboard/server/tls.ts";
import { BackupError, createBackup, deleteBackup, exportBackup, findBackup, listBackups, readArchiveFile, restoreArchive, unpack } from "../dashboard/server/backup.ts";
import { ensureSetupSecret } from "../dashboard/server/setup-secret.ts";
import { holdMaintenance, MaintenanceError } from "../dashboard/server/maintenance.ts";
import { PrivateFileError, writePrivateFile } from "../dashboard/server/private-files.ts";
import { applyFix, FIXES, FixError, redact, redactText, runDiagnostics, type Check, type Context } from "../dashboard/server/diagnostics.ts";
import { LOG_FILE, START_LOG } from "../dashboard/server/managed.ts";
import { ADDRESS_FILE, CliError, currentCrash, freePort, lastCrash, readAddress, serverState, startServer, stopServer, type Paths } from "./lifecycle.ts";
import { checkAddress, connectDomain, disconnectDomain, domainOrigin, forgetDomain, forgettable, inUse, listAddresses } from "./domain.ts";
import { markdown, privateHere, scrub } from "./report.ts";
import { applyAutostart, launch, openFolderCommand, resources, revealCommand, signInCommand } from "./system.ts";

/** Left by `stop --remember` for the `resume` after an upgrade. */
const RESUME_FILE = "resume.json";
const dashboardRoot = fileURLToPath(new URL("../dashboard/", import.meta.url));

// ---------- arguments ----------

type Flags = { json: boolean; yes: boolean; follow: boolean; fix: boolean; start: boolean; firewall: boolean; remember: boolean; wait: boolean; skipCheck: boolean; refresh?: boolean; quiet?: boolean; noResources?: boolean; values: Record<string, string> };
const VALUE_FLAGS = ["--data-dir", "--mode", "--port", "--public-url", "--lan-address", "--at-sign-in"];

export function parseArgs(argv: string[]): { words: string[]; flags: Flags } {
  const words: string[] = [];
  const flags: Flags = { json: false, yes: false, follow: false, fix: false, start: false, firewall: false, remember: false, wait: false, skipCheck: false, values: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") flags.json = true;
    else if (a === "--yes" || a === "-y") flags.yes = true;
    else if (a === "--follow" || a === "-f") flags.follow = true;
    else if (a === "--fix") flags.fix = true;
    else if (a === "--start") flags.start = true;
    else if (a === "--firewall") flags.firewall = true;
    else if (a === "--remember") flags.remember = true;
    else if (a === "--wait") flags.wait = true;
    else if (a === "--skip-check") flags.skipCheck = true;
    else if (a === "--refresh") flags.refresh = true;
    else if (a === "--quiet") flags.quiet = true;
    else if (a === "--no-resources") flags.noResources = true;
    else if (a === "--help" || a === "-h") words.unshift("help");
    else if (a === "--version") words.unshift("version");
    else if (VALUE_FLAGS.includes(a.split("=")[0]!)) {
      const [name, inline] = a.split(/=(.*)/s) as [string, string | undefined];
      const value = inline ?? argv[++i];
      if (value === undefined) throw new CliError(`${name} needs a value.`);
      flags.values[name.slice(2)] = value;
    } else if (a.startsWith("--")) throw new CliError(`Unknown option ${a}. Run "remote-server help".`);
    else words.push(a);
  }
  return { words, flags };
}

// ---------- output ----------

let jsonMode = false;
function done(data: Record<string, unknown>, text: string | string[]) {
  if (jsonMode) process.stdout.write(JSON.stringify({ ok: true, ...data }) + "\n");
  else if (text.length) process.stdout.write((Array.isArray(text) ? text.join("\n") : text) + "\n");
}

const table = (rows: [string, string][]) => {
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  return rows.map(([k, v]) => k.padEnd(width) + v);
};

const size = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

function uptime(from: string | null) {
  if (!from) return "";
  let s = Math.max(0, Math.floor((Date.now() - Date.parse(from)) / 1000));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

async function confirm(question: string, flags: Flags): Promise<void> {
  if (flags.yes) return;
  if (jsonMode || !process.stdin.isTTY) throw new CliError(`${question} Add --yes to go ahead.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  if (answer !== "y" && answer !== "yes") throw new CliError("Cancelled.");
}

// ---------- shared facts ----------

function versionInfo() {
  let version = "0.0.0";
  let channel = "development";
  try {
    version = (JSON.parse(readFileSync(join(dashboardRoot, "package.json"), "utf8")) as { version: string }).version;
  } catch {}
  try {
    const b = JSON.parse(readFileSync(join(dashboardRoot, "dist", "build-info.json"), "utf8")) as { version?: string; channel?: string };
    if (b.version) version = b.version;
    if (b.channel) channel = b.channel;
  } catch {}
  return { version, channel };
}

function settingsOrDefaults(paths: Paths): { settings: ServerSettings; exists: boolean; error: string } {
  try {
    return { ...readSettings(paths.dataDir), error: "" };
  } catch (e) {
    return { settings: defaultSettings(), exists: true, error: (e as Error).message };
  }
}

function context(paths: Paths): Context {
  const s = serverState(paths.dataDir);
  return {
    authFile: paths.authFile, dataDir: paths.dataDir, env: process.env, inServer: false, version: versionInfo().version,
    running: s.pid ? { pid: s.pid, startedAt: s.startedAt ?? undefined, origin: s.status?.origin, listen: s.status?.listen } : null,
    crash: s.pid ? null : currentCrash(paths.dataDir),
  };
}

/** Whether auth.json has an Owner yet. A file that can't be read counts as set up, so no code is made for it. */
function ownerExists(authFile: string): boolean {
  try {
    return !!(JSON.parse(readFileSync(authFile, "utf8")) as { owner?: unknown }).owner;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * The setup code and the address that opens the dashboard with it, while there is no Owner (setup-secret.ts). The code
 * goes in the URL fragment, which the browser never sends to the server.
 */
function setupAccess(paths: Paths, origin: string): { setupCode: string | null; setupUrl: string | null } {
  if (ownerExists(paths.authFile)) return { setupCode: null, setupUrl: null };
  const code = ensureSetupSecret(paths.dataDir);
  return { setupCode: code, setupUrl: origin ? `${origin}/#setup=${code}` : null };
}

/** This computer's own address, which works in every mode. `url` is what the app shows and opens, `plain` the same over http. */
async function localAddress(paths: Paths, settings: ServerSettings, origin: string) {
  const port = (() => { try { return resolveNetwork(settings, process.env).port; } catch { return settings.port; } })();
  const plain = localhostOrigin("http", port);
  const secure = origin !== plain; // REMOTE_ORIGIN can ask for http, and a certificate can fail.
  return { url: secure ? localhostOrigin("https", port) : plain, plain, trusted: secure && await localhostTrusted(paths.dataDir), canTrust: secure && canTrust() };
}

async function statusData(paths: Paths, noResources = false) {
  const s = serverState(paths.dataDir);
  const { settings, error } = settingsOrDefaults(paths);
  let origin = s.status?.origin ?? "";
  if (!origin && !error) try { origin = resolveNetwork(settings, process.env).origin; } catch {}
  const cert = settings.mode === "lan" ? inspectCertificate(paths.dataDir) : null;
  let lastBackup = null;
  try { lastBackup = listBackups(paths.authFile)[0] ?? null; } catch { /* Reported by diagnostics. */ }
  return {
    ...setupAccess(paths, origin),
    name: hostname(),
    state: s.state,
    stoppedUnexpectedly: s.state === "stopped" && !!s.crashed,
    lastCrash: lastCrash(paths.dataDir),
    pid: s.pid,
    startedAt: s.startedAt,
    uptimeSeconds: s.startedAt && s.state !== "stopped" ? Math.floor((Date.now() - Date.parse(s.startedAt)) / 1000) : null,
    mode: settings.mode,
    origin,
    local: await localAddress(paths, settings, origin),
    listen: s.status?.listen ?? null,
    pin: s.status?.pin ?? cert?.pin ?? null,
    connected: s.status?.connected ?? 0,
    // The address changed since someone last looked: paired devices need the new one.
    addressChangedFrom: settings.mode === "lan" ? readAddress(paths.dataDir)?.previous ?? null : null,
    ...(noResources ? { cpuPercent: null, memoryPercent: null, diskPercent: null }
      : resources(s.status && s.state !== "stopped" ? { cpu: s.status.cpu, rss: s.status.rss } : null, paths.dataDir)),
    version: s.status?.version ?? versionInfo().version,
    dataDir: paths.dataDir,
    database: { path: activityFile(paths.authFile), bytes: existsSync(activityFile(paths.authFile)) ? statSync(activityFile(paths.authFile)).size : 0 },
    lastBackup,
    settingsError: error || null,
  };
}

// ---------- logs ----------

type LogEntry = { at: string; level: "info" | "warn" | "error"; text: string };
const LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (INFO|WARN|ERROR)\s+(.*)$/;

export function parseLog(text: string): LogEntry[] {
  const out: LogEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const m = LINE.exec(line);
    if (m) out.push({ at: m[1]!, level: m[2]!.toLowerCase() as LogEntry["level"], text: m[3]! });
    else if (out.length) out[out.length - 1]!.text += "\n" + line;
    else out.push({ at: "", level: "info", text: line });
  }
  return out;
}

function readLogs(dataDir: string, count: number): LogEntry[] {
  const file = join(dataDir, LOG_FILE);
  let text = "";
  for (const f of [`${file}.1`, file]) if (existsSync(f)) text += readFileSync(f, "utf8");
  return parseLog(text).slice(-count);
}

async function followLogs(dataDir: string) {
  const file = join(dataDir, LOG_FILE);
  let at = existsSync(file) ? statSync(file).size : 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    let now = 0;
    try { now = statSync(file).size; } catch { continue; }
    if (now < at) at = 0; // Rotated.
    if (now === at) continue;
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(now - at);
    readSync(fd, buf, 0, buf.length, at);
    closeSync(fd);
    at = now;
    for (const e of parseLog(buf.toString("utf8"))) print(e);
  }
}

const print = (e: LogEntry) => process.stdout.write(jsonMode ? JSON.stringify(e) + "\n" : `${e.at.replace("T", " ").slice(0, 19)}  ${e.level.toUpperCase().padEnd(5)}  ${e.text}\n`);

// ---------- commands ----------

const HELP = `Usage: remote-server <command> [options]

Server
  status [--no-resources]         Show the state, address, uptime and load
  start | stop | restart          Run or stop the server in the background
  restart --firewall              Restart, and let your home network through Windows Firewall
  logs [count] [--follow]         Show the last log lines (50), or keep showing new ones
  version                         Show the version and the data folder

Address
  setup                           Choose who can reach the dashboard. Options:
    --mode lan|local              Other devices at home, or only this computer
    --port <number>               The port to use
    --lan-address <address>       A fixed home network address (lan mode)
    --firewall                    Let your home network through Windows Firewall (lan mode)
    --at-sign-in on|off           Start when you sign in to this computer
    --start                       Start the server afterwards
  domain connect <address>        Use an address for your other devices, once it is checked to reach this
                                  server. It replaces the one in use, and the server restarts
    --wait                        Wait while you sign in to a page in front of it
    --skip-check                  Save it without the check
  domain check <address>          Look whether an address reaches this server. Changes nothing
  domain find [--refresh]         Show the web addresses that lead to this server, or did before.
                                  --refresh brings back deleted ones that still do
  domain forget <address>         Delete an address from that list. One in use is stopped first
  domain disconnect               Stop using the address. Only this computer opens the dashboard then
  certificate trust | untrust     Let browsers on this computer open https://localhost without a warning,
                                  or take that back. Windows asks you first

Settings
  config get [key]                Show all settings or one
  config set <key> <value> ...    Change one or more settings

Backups and data
  backup create | list            Make a backup, or list them
  backup restore <id|file>        Restore a backup. The current data is backed up first
  backup export <id> <file>       Copy a backup to a file
  backup delete <id>              Delete a saved backup
  db check | compact | path       Check or compact the activity database, or show where it is
  open data | db                  Show the data folder or the database file

Problems
  diagnose [--fix]                Check the server, network and data, and repair what it can
  diagnose report                 Print a short report to share, without names and addresses
  diagnose export [file]          Save a full report, without passwords and keys
  fix <id>                        Run one repair that diagnose names

Options for every command
  --yes                           Don't ask before a change
  --json                          Print one JSON object: { "ok": true, ... } or { "ok": false, "error": "..." }
  --data-dir <folder>             Use another data folder`;

const CONFIG_KEYS = ["mode", "port", "publicUrl", "lanAddress", "trustProxy", "discovery", "startup.atSignIn", "startup.minimized",
  "startup.keepRunningWhenClosed", "backups.daily", "backups.hour", "backups.minute", "backups.every", "backups.unit", "backups.keepDays"];
const NETWORK_KEYS = ["mode", "port", "publicUrl", "lanAddress", "trustProxy", "discovery"];

/** Applies `config set key value [key value ...]` in order, then validates the result once. */
export function setSettings(current: ServerSettings, pairs: string[]): ServerSettings {
  if (!pairs.length || pairs.length % 2) throw new CliError("Usage: remote-server config set <key> <value> [<key> <value> ...]");
  let next = current;
  for (let i = 0; i < pairs.length; i += 2) next = setSetting(next, pairs[i]!, pairs[i + 1]!, false);
  try {
    return validateSettings(next);
  } catch (e) {
    throw new CliError((e as Error).message);
  }
}

/** Applies `config set key value` to settings, with the follow-on changes a mode switch needs. */
export function setSetting(current: ServerSettings, key: string, raw: string, validate = true): ServerSettings {
  if (!CONFIG_KEYS.includes(key)) throw new CliError(`Unknown setting ${key}. Settings: ${CONFIG_KEYS.join(", ")}.`);
  const next = structuredClone(current) as ServerSettings & Record<string, unknown>;
  const value: unknown = /^(true|on|yes)$/i.test(raw) ? true : /^(false|off|no)$/i.test(raw) ? false : /^\d+$/.test(raw) ? Number(raw) : raw;
  const [a, b] = key.split(".") as [string, string | undefined];
  if (b) (next[a] as Record<string, unknown>)[b] = value;
  else next[a] = value;
  if (key === "mode" && value !== current.mode) {
    const mode = value as Mode;
    if (!MODES.includes(mode)) throw new CliError(`mode must be one of ${MODES.join(", ")}.`);
    next.trustProxy = mode === "proxy";
    next.discovery = mode === "lan";
    next.lanAddress = "";
  }
  if (!validate) return next;
  try {
    return validateSettings(next);
  } catch (e) {
    throw new CliError((e as Error).message);
  }
}

const UNCHECKED = "An address is saved only after it reaches this server. Run setup --mode local --start, then domain connect <domain>. --skip-check saves it unchecked.";

async function setup(paths: Paths, flags: Flags) {
  let mode = flags.values.mode as Mode | undefined;
  if (!mode) {
    if (jsonMode || !process.stdin.isTTY) throw new CliError("Choose a mode: --mode local, lan or proxy.");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    process.stdout.write(["Who should be able to reach this server?", "  1  Other devices at home", "  2  Only this computer, or your own domain, which you connect afterwards", ""].join("\n"));
    const pick = (await rl.question("Choose 1 or 2: ")).trim();
    mode = ({ "1": "lan", "2": "local" } as Record<string, Mode>)[pick];
    rl.close();
    if (!mode) throw new CliError("Cancelled.");
  }
  if (!MODES.includes(mode)) throw new CliError(`mode must be one of ${MODES.join(", ")}.`);
  if (mode === "proxy" && !flags.skipCheck) throw new CliError(UNCHECKED);
  const atSignIn = flags.values["at-sign-in"];
  if (atSignIn !== undefined && atSignIn !== "on" && atSignIn !== "off") throw new CliError("--at-sign-in is on or off.");
  const { settings: before, exists } = settingsOrDefaults(paths);
  let next: ServerSettings = {
    ...defaultSettings(mode),
    startup: atSignIn ? { ...before.startup, atSignIn: atSignIn === "on" } : before.startup,
    backups: exists ? before.backups : { ...before.backups, keepDays: 30 },
    port: flags.values.port ? Number(flags.values.port) : before.port,
    publicUrl: mode === "proxy" ? flags.values["public-url"] ?? before.publicUrl : "",
    // Empty follows the router: the address is picked at each start.
    lanAddress: mode === "lan" ? flags.values["lan-address"] ?? "" : "",
  };
  try {
    next = validateSettings(next);
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  if (mode === "lan" && !next.lanAddress && !primaryLanAddress()) throw new CliError("This computer isn't connected to a network. Connect it, then run setup again.");
  if (flags.start && serverState(paths.dataDir).state !== "stopped") await stopServer(paths);
  // Without --port, a port another program holds is stepped over rather than reported.
  const net = resolveNetwork(next, process.env);
  if (!flags.values.port && !net.overridden.length && serverState(paths.dataDir).state === "stopped")
    next.port = await freePort(next.port, [net.host, ...net.extraHosts]);
  // Only when asked: this writes the account's sign-in entry, not the data folder.
  if (atSignIn) await applyAutostart(next.startup.atSignIn, signInCommand(process.env, fileURLToPath(import.meta.url), next.startup.minimized));
  const saved = writeSettings(paths.dataDir, next);
  const origin = resolveNetwork(saved, process.env).origin;
  const cert = mode === "lan" ? ensureCertificate(paths.dataDir, { extraNames: namesFor(origin, saved.lanAddress) }) : null;
  // Before the server listens, so Windows doesn't raise its own prompt over ours.
  const firewall = flags.firewall ? await openFirewall(paths) : null;
  const started = flags.start ? (await startServer(paths)).status : null;
  const access = setupAccess(paths, origin);
  const open = access.setupUrl ?? origin;
  done({ settings: saved, origin, pin: cert?.pin ?? null, started: !!started, firewall, ...access },
    [`Saved ${mode} mode. The dashboard address is ${origin}.`,
      ...(firewall?.state === "blocked" ? [`Windows Firewall: ${firewall.detail}.`] : []),
      ...(cert ? [`Certificate pin ${cert.pin}`] : []),
      ...(access.setupCode
        ? [started ? `Remote Server is running. Open ${open} to create the owner account.` : `Run "remote-server start", then open ${open} to create the owner account.`,
          `Setup code (if the page asks for it): ${access.setupCode}`]
        : [started ? "Remote Server is running." : 'Run "remote-server start" to start it.'])]);
}

export type Firewall = { state: "allowed" | "blocked" | "skipped"; detail: string };

/**
 * Adds the firewall rule when the check asks for it, then checks again: Windows' prompt can be declined, and the
 * command doesn't always say so.
 */
export async function allowThroughFirewall(check: () => Promise<Check | undefined>, apply: () => Promise<unknown>): Promise<Firewall> {
  let found = await check();
  if (found?.fix?.id === "allow-firewall") {
    try {
      await apply();
    } catch {}
    found = await check();
  }
  if (!found || found.status === "skip") return { state: "skipped", detail: "" };
  return found.status === "pass" ? { state: "allowed", detail: "" } : { state: "blocked", detail: found.detail };
}

const openFirewall = (paths: Paths) => allowThroughFirewall(
  async () => (await runDiagnostics(context(paths))).find((c) => c.id === "firewall"),
  () => applyFix(context(paths), "allow-firewall"),
);

/**
 * Restores a backup. The maintenance lock is held from before the archive is checked until its files are in place, so
 * nothing can start the server in between (maintenance.ts). If putting the files in place fails, restoreArchive has put
 * the old ones back, and a server that was running is started again on them. If the server doesn't start again after
 * a successful restore, the error says so: the restored data stays in place and the old data is in a backup.
 */
async function restore(paths: Paths, arg: string, flags: Flags, version: string) {
  if (!arg) throw new CliError("Usage: remote-server backup restore <id|file>");
  const source = arg.toLowerCase().endsWith(".rsbak") || arg.includes("/") || arg.includes("\\") ? resolve(arg) : findBackup(paths.authFile, arg).file;
  if (!existsSync(source)) throw new CliError(`${source} doesn't exist.`);
  const release = holdMaintenance(paths.dataDir, "restoring a backup");
  let was = false;
  let before: ReturnType<typeof createBackup> | null = null;
  let header: ReturnType<typeof unpack>["header"];
  try {
    const archive = readArchiveFile(source);
    header = unpack(archive).header; // Checked before anything stops.
    was = serverState(paths.dataDir).state !== "stopped";
    await confirm(`Restore the backup from ${new Date(header.createdAt).toLocaleString()}? ${was ? "The server stops and starts again. " : ""}The current data is backed up first.`, flags);
    if (was) await stopServer(paths);
    before = existsSync(paths.authFile) ? createBackup(paths.authFile, "before-restore", version) : null;
    try {
      restoreArchive(paths.authFile, archive);
    } catch (e) {
      release();
      let again = "";
      if (was) {
        try {
          await startServer(paths);
          again = " Remote Server started again with the data it had.";
        } catch (err) {
          again = ` Remote Server didn't start again: ${(err as Error).message}`;
        }
      }
      throw new CliError(`${(e as Error).message}${before ? ` The data from before is also in backup ${before.id}.` : ""}${again}`);
    }
  } finally {
    release();
  }
  let started = null;
  if (was) {
    try {
      started = (await startServer(paths)).status;
    } catch (e) {
      throw new CliError(`The backup from ${new Date(header.createdAt).toLocaleString()} was restored, but Remote Server didn't start again: ${(e as Error).message}${before ? ` The data from before is backup ${before.id}.` : ""} ${jsonMode ? "Choose Run tests" : 'Run "remote-server diagnose"'} to see what is wrong.`);
    }
  }
  return done({ restored: header, before, restarted: !!started },
    [`Restored the backup from ${new Date(header.createdAt).toLocaleString()}.`, ...(before ? [`The data from before is backup ${before.id}.`] : []), ...(started ? ["Remote Server started again."] : [])]);
}

function checkLines(checks: Check[]) {
  const label = { pass: "PASS", warn: "WARN", fail: "FAIL", skip: "SKIP" } as const;
  return checks.map((c) => `${label[c.status].padEnd(6)}${c.title.padEnd(20)}${c.detail}${c.fix ? `  [fix: remote-server fix ${c.fix.id}]` : ""}`);
}

async function report(paths: Paths): Promise<string> {
  const { settings, error } = settingsOrDefaults(paths);
  const status = await statusData(paths);
  const crash = status.stoppedUnexpectedly ? status.lastCrash : null;
  let startLog: string[] = [];
  if (status.state !== "running") try { startLog = readFileSync(join(paths.dataDir, START_LOG), "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-20); } catch {}
  let checks: Check[] | null = null;
  try { checks = await runDiagnostics(context(paths)); } catch {}
  return scrub(markdown({
    ...versionInfo(), state: crash ? "stopped unexpectedly" : status.state, mode: settings.mode, port: settings.port, origin: status.origin,
    atSignIn: settings.startup.atSignIn, daily: settings.backups.daily,
    problems: [...(error ? [error] : []), ...(crash ? [`It stopped on its own at ${crash.at}.`] : []), ...(startLog.length ? ["The last start said:", "```text", ...startLog, "```"] : [])],
    checks, log: readLogs(paths.dataDir, 50).map((e) => `${e.at.slice(0, 19)} ${e.level.toUpperCase()} ${e.text}`),
  }), privateHere(paths.authFile));
}

async function fix(paths: Paths, id: string, flags: Flags): Promise<string> {
  const known = FIXES[id];
  if (!known) throw new CliError(`No fix called ${id}. Run "remote-server diagnose" to see them.`);
  if (known.needsConfirmation) await confirm(`${known.label}: ${id}?`, flags);
  if (id === "start-server") {
    const r = await startServer(paths);
    return r.already ? "Remote Server was already running." : `Remote Server started on ${r.status.origin}.`;
  }
  if (id === "restart-server") {
    await stopServer(paths);
    const r = await startServer(paths);
    return `Remote Server restarted on ${r.status.origin}.`;
  }
  if (id === "allow-firewall") {
    const r = await openFirewall(paths);
    if (r.state === "blocked") throw new CliError(`Windows Firewall still blocks other devices. ${r.detail}.`);
    return r.state === "allowed" ? "Other devices at home can reach this computer." : "Nothing to allow.";
  }
  try {
    return await applyFix(context(paths), id);
  } catch (e) {
    if (e instanceof FixError) throw new CliError(e.message);
    throw e;
  }
}

async function main(argv: string[]) {
  const { words, flags } = parseArgs(argv);
  jsonMode = flags.json;
  if (flags.values["data-dir"]) process.env.REMOTE_AUTH_FILE = join(resolve(flags.values["data-dir"]), "auth.json");
  const authFile = authFilePath();
  const paths: Paths = { authFile, dataDir: dataDirOf(authFile) };
  const [cmd = "help", sub = "", arg = "", arg2 = ""] = words;

  switch (cmd) {
    case "help":
      return done({ help: HELP }, HELP);
    case "version": {
      const v = versionInfo();
      return done({ ...v, node: process.version, platform: process.platform, dataDir: paths.dataDir }, table([["Remote Server", `${v.version} (${v.channel})`], ["Node", process.version], ["Data folder", paths.dataDir]]));
    }
    case "start": {
      const r = await startServer(paths);
      rmSync(join(paths.dataDir, RESUME_FILE), { force: true });
      return done({ already: r.already, status: r.status }, [r.already ? "Remote Server is already running." : "Remote Server started.", `Dashboard: ${r.status.origin}`, ...(r.status.pin ? [`Certificate pin: ${r.status.pin}`] : [])]);
    }
    case "stop": {
      const r = await stopServer(paths);
      if (flags.remember && r.stopped) writePrivateFile(join(paths.dataDir, RESUME_FILE), "{}");
      // A stop someone asked for cancels an upgrade's pending start.
      else if (!flags.remember) rmSync(join(paths.dataDir, RESUME_FILE), { force: true });
      return done(r, r.stopped ? (r.forced ? "Remote Server stopped (it had to be ended by force)." : "Remote Server stopped.") : "Remote Server isn't running.");
    }
    case "resume": {
      const marker = join(paths.dataDir, RESUME_FILE);
      if (!existsSync(marker)) return done({ started: false }, []);
      // Kept until the server is ready, so a failed start is tried again (the app does at its next start).
      const r = await startServer(paths);
      rmSync(marker, { force: true });
      return done({ started: true, status: r.status }, "Remote Server started again.");
    }
    case "restart": {
      await stopServer(paths);
      const firewall = flags.firewall ? await openFirewall(paths) : null;
      const r = await startServer(paths);
      return done({ status: r.status, firewall }, [`Remote Server restarted.`, `Dashboard: ${r.status.origin}`, ...(firewall?.state === "blocked" ? [`Windows Firewall: ${firewall.detail}.`] : [])]);
    }
    case "status": {
      const s = await statusData(paths, flags.noResources);
      return done(s, table([
        ["Name", s.name],
        ["Status", s.stoppedUnexpectedly ? "stopped unexpectedly (see remote-server logs)" : s.state],
        ["Uptime", s.state === "stopped" ? "-" : uptime(s.startedAt)],
        ["Dashboard", s.origin || "-"],
        ...(s.origin === s.local.url ? [] : [["On this computer", s.local.url] as [string, string]]),
        ["Mode", s.mode],
        ["Listening on", s.listen ?? "-"],
        ["Connected", String(s.connected)],
        ["CPU", s.cpuPercent === null ? "-" : `${s.cpuPercent}%`],
        ["Memory", s.memoryPercent === null ? "-" : `${s.memoryPercent}%`],
        ["Disk", s.diskPercent === null ? "-" : `${s.diskPercent}% used`],
        ["Certificate pin", s.pin ?? "-"],
        ...(s.setupCode ? [["Setup code", s.setupCode] as [string, string], ["Set up at", s.setupUrl ?? "-"] as [string, string]] : []),
        ["Version", s.version],
        ["Data folder", s.dataDir],
        ...(s.settingsError ? [["Settings", s.settingsError] as [string, string]] : []),
      ]));
    }
    case "setup":
      return setup(paths, flags);
    case "domain": {
      if (sub === "connect" && arg) {
        const r = await connectDomain(paths, arg, { wait: flags.wait, skipCheck: flags.skipCheck });
        return done({ ...r }, r.state === "connected" ? [`${r.origin} is in use.`, ...r.notes]
          : [`${r.by} asks people to sign in before ${domainOrigin(arg)}, so nothing changed yet. Run this again with --wait, and open the address it shows in your browser.`]);
      }
      if (sub === "check" && arg) {
        const r = await checkAddress(paths, arg);
        return done({ ...r }, r.state === "ready" ? [`${r.origin} works.`, ...r.notes]
          : r.state === "sign-in" ? [`${r.by} asks people to sign in at ${r.origin} first.`, ...r.notes]
          : [r.detail, ...helpLines(r.help)]);
      }
      if (sub === "disconnect") {
        const r = await disconnectDomain(paths);
        return done({ ...r }, `The dashboard is at ${r.origin} on this computer only.`);
      }
      if (sub === "find") {
        const { settings } = settingsOrDefaults(paths);
        const links = await listAddresses(paths, { refresh: flags.refresh });
        const away = awayHelp(resolveNetwork(settings, process.env).port);
        const about = (l: (typeof links)[number]) => settings.mode === "proxy" && settings.publicUrl === l.origin ? "in use" : l.detail ? `can't be used yet: ${l.detail}`
          : !l.detected ? "not found any more" : l.by ? `found in ${l.by}` : "someone opened this server with it, so use it only if it's yours";
        return done({ links, away }, links.length ? links.map((l) => `${l.insecure ?? l.origin}  ${about(l)}`)
          : ["No addresses for your other devices were found. You can set one up:", ...away.flatMap(helpLines)]);
      }
      if (sub === "forget" && arg) {
        const origin = forgettable(arg);
        if (inUse(paths, origin)) await confirm(`${origin} is in use. Stop using it and delete it?`, flags);
        const r = await forgetDomain(paths, origin);
        return done({ ...r }, [`${r.origin} is deleted from the list.`, ...(r.disconnected ? ["The dashboard is on this computer only."] : [])]);
      }
      if (sub === "cancel") {
        forget(paths.dataDir);
        return done({}, []);
      }
      throw new CliError("Use remote-server domain find, domain check <address>, domain connect <address>, domain disconnect or domain forget <address>.");
    }
    case "certificate": {
      if (!canTrust()) throw new CliError("This is only needed on Windows. Elsewhere, add the certificate to your browser yourself.");
      if (sub === "trust") {
        if (!await trustLocalhost(paths.dataDir)) throw new CliError("Windows doesn't trust the certificate yet. Try again and choose Yes when Windows asks.");
        return done({}, "Browsers on this computer now open https://localhost without a warning. You may need to restart them.");
      }
      if (sub === "untrust") {
        const left = await untrustLocalhost(paths.dataDir, { quiet: flags.quiet });
        return done({ left }, left ? "The certificate is still listed in Windows, but its key is deleted, so nobody can use it." : "Windows no longer trusts the certificate for https://localhost.");
      }
      throw new CliError("Use remote-server certificate trust or certificate untrust.");
    }
    case "address": {
      if (sub !== "seen") throw new CliError("Use remote-server address seen.");
      const known = readAddress(paths.dataDir);
      if (known) writePrivateFile(join(paths.dataDir, ADDRESS_FILE), JSON.stringify({ ...known, previous: null }));
      return done({}, []);
    }
    case "diagnose": {
      if (sub === "report") {
        const text = await report(paths);
        return done({ markdown: text }, text);
      }
      if (sub === "export") {
        const ctx = context(paths);
        const report = redact({ // The setup code is a secret too.
          generatedAt: new Date().toISOString(), ...versionInfo(), node: process.version, platform: process.platform,
          settings: settingsOrDefaults(paths), status: await statusData(paths), addresses: lanAddresses(),
          checks: await runDiagnostics(ctx), logs: readLogs(paths.dataDir, 300).map((e) => ({ ...e, text: redactText(e.text) })),
        });
        const file = resolve(arg || `remote-server-diagnostics-${new Date().toISOString().slice(0, 10)}.json`);
        writePrivateFile(file, JSON.stringify(report, null, 2));
        return done({ file }, `Saved ${file}. Passwords, keys, tokens and sessions are removed.`);
      }
      let checks = await runDiagnostics(context(paths));
      const fixed: { id: string; message: string }[] = [];
      if (flags.fix) {
        for (const c of checks) {
          if (!c.fix || c.status === "pass" || c.status === "skip") continue;
          if ((c.fix.needsConfirmation || c.fix.needsAdmin) && !flags.yes) continue;
          try {
            fixed.push({ id: c.fix.id, message: await fix(paths, c.fix.id, flags) });
          } catch (e) {
            fixed.push({ id: c.fix.id, message: `Not fixed: ${(e as Error).message}` });
          }
        }
        if (fixed.length) checks = await runDiagnostics(context(paths));
      }
      return done({ checks, fixed }, [...checkLines(checks), ...fixed.map((f) => `Fixed ${f.id}: ${f.message}`)]);
    }
    case "fix": {
      if (!sub) throw new CliError("Name a fix listed by remote-server diagnose.");
      const message = await fix(paths, sub, flags);
      return done({ id: sub, message }, message);
    }
    case "logs": {
      const count = Math.min(5000, Number(words.slice(1).find((w) => /^\d+$/.test(w))) || 50);
      const entries = readLogs(paths.dataDir, count);
      if (flags.follow) {
        for (const e of entries) print(e);
        return followLogs(paths.dataDir);
      }
      if (jsonMode) return done({ entries, file: join(paths.dataDir, LOG_FILE) }, []);
      for (const e of entries) print(e);
      return;
    }
    case "backup": {
      const version = versionInfo().version;
      if (sub === "create") {
        const b = createBackup(paths.authFile, "manual", version);
        return done({ backup: b }, `Backup ${b.id} created (${size(b.size)}). It holds passwords and keys: keep it private.`);
      }
      if (sub === "list" || !sub) {
        const list = listBackups(paths.authFile);
        return done({ backups: list, dir: join(paths.dataDir, "backups") }, list.length
          ? list.map((b) => `${b.id.padEnd(40)}${new Date(b.createdAt).toLocaleString().padEnd(24)}${size(b.size)}`) : "No backups yet.");
      }
      if (sub === "delete") {
        if (!arg || arg2) throw new CliError("Usage: remote-server backup delete <id>");
        const b = findBackup(paths.authFile, arg);
        await confirm(`Permanently delete backup ${b.id}?`, flags);
        deleteBackup(paths.authFile, b.id);
        return done({ id: b.id }, `Deleted backup ${b.id}.`);
      }
      if (sub === "export") {
        if (!arg || !arg2) throw new CliError("Usage: remote-server backup export <id> <file>");
        const file = exportBackup(paths.authFile, arg, resolve(arg2));
        return done({ file }, `Saved ${file}. It holds passwords and keys: keep it private.`);
      }
      if (sub === "restore") return restore(paths, arg, flags, version);
      throw new CliError(`Unknown backup command ${sub}. Use create, list, restore, export or delete.`);
    }
    case "db": {
      const file = activityFile(paths.authFile);
      if (sub === "path") return done({ path: file, exists: existsSync(file) }, file);
      if (!existsSync(file)) throw new CliError(`There is no database yet (${file}). It is created when the server first records activity.`);
      const maintenance = join(paths.dataDir, "maintenance.json");
      const note = (patch: Record<string, unknown>) => {
        let m: Record<string, unknown> = {};
        try { m = JSON.parse(readFileSync(maintenance, "utf8")) as Record<string, unknown>; } catch {}
        writeFileSync(maintenance, JSON.stringify({ ...m, ...patch }, null, 2), { mode: 0o600 });
      };
      if (sub === "check") {
        const db = new DatabaseSync(file, { readOnly: true });
        let rows: string[];
        try {
          db.exec("PRAGMA busy_timeout = 5000");
          rows = (db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[]).map((r) => r.integrity_check);
        } finally {
          db.close();
        }
        const ok = rows.length === 1 && rows[0] === "ok";
        const result = { at: new Date().toISOString(), ok, problems: ok ? [] : rows.slice(0, 20), bytes: statSync(file).size };
        note({ lastCheck: result });
        if (!ok) throw new CliError(`The database is damaged: ${rows.slice(0, 3).join("; ")}. Restore a backup.`);
        return done(result, `No problems found (${size(result.bytes)}).`);
      }
      if (sub === "compact") {
        const before = statSync(file).size;
        const db = new DatabaseSync(file);
        try {
          db.exec("PRAGMA busy_timeout = 10000");
          db.exec("VACUUM");
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (e) {
          throw new CliError(`Couldn't compact the database: ${(e as Error).message}. Stop the server and try again.`);
        } finally {
          db.close();
        }
        const result = { at: new Date().toISOString(), before, after: statSync(file).size };
        note({ lastCompact: result });
        return done(result, `Compacted from ${size(before)} to ${size(result.after)}.`);
      }
      if (!sub) {
        let m: Record<string, unknown> = {};
        try { m = JSON.parse(readFileSync(maintenance, "utf8")) as Record<string, unknown>; } catch {}
        return done({ path: file, bytes: statSync(file).size, ...m }, table([["Path", file], ["Size", size(statSync(file).size)]]));
      }
      throw new CliError(`Unknown db command ${sub}. Use check, compact or path.`);
    }
    case "config": {
      if (sub === "get" || !sub) {
        const s = settingsOrDefaults(paths);
        let network = null;
        if (!s.error) try { network = resolveNetwork(s.settings, process.env); } catch {}
        if (arg) {
          const value = arg.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), s.settings);
          if (value === undefined) throw new CliError(`Unknown setting ${arg}.`);
          return done({ key: arg, value }, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        return done({ settings: s.settings, exists: s.exists, error: s.error || null, effective: network, file: join(paths.dataDir, "server.json"), addresses: lanAddresses(), primaryAddress: primaryLanAddress() },
          [...(s.error ? [`Problem: ${s.error}`] : []), JSON.stringify(s.settings, null, 2), ...(network?.overridden.length ? [`Environment overrides: ${network.overridden.join(", ")}`] : [])]);
      }
      if (sub === "set") {
        const pairs = words.slice(2);
        const keys = pairs.filter((_, i) => i % 2 === 0);
        const current = settingsOrDefaults(paths);
        if (current.error) throw new CliError(`${current.error} ${jsonMode ? "Choose Run tests, then Reset settings" : 'Run "remote-server fix reset-settings"'} to start again from the defaults.`);
        const next = setSettings(current.settings, pairs);
        if (next.mode === "proxy" && !flags.skipCheck && (current.settings.mode !== "proxy" || next.publicUrl !== current.settings.publicUrl))
          throw new CliError("Use domain connect <domain>, which checks that the address reaches this server first. --skip-check saves it unchecked.");
        if (next.mode === "lan" && !next.lanAddress && !primaryLanAddress()) throw new CliError("This computer isn't connected to a network, so lan mode has no address to use.");
        writeSettings(paths.dataDir, next);
        if (next.startup.atSignIn !== current.settings.startup.atSignIn || (next.startup.atSignIn && next.startup.minimized !== current.settings.startup.minimized))
          await applyAutostart(next.startup.atSignIn, signInCommand(process.env, fileURLToPath(import.meta.url), next.startup.minimized));
        if (next.mode === "lan") ensureCertificate(paths.dataDir, { extraNames: namesFor(resolveNetwork(next, process.env).origin, next.lanAddress) });
        const changed = NETWORK_KEYS.some((k) => JSON.stringify((next as Record<string, unknown>)[k]) !== JSON.stringify((current.settings as Record<string, unknown>)[k]));
        const restart = changed && serverState(paths.dataDir).state !== "stopped";
        return done({ settings: next, restartNeeded: restart }, [...keys.map((k, i) => `${k} is now ${pairs[i * 2 + 1]}.`), ...(restart ? ['Restart the server to use it: remote-server restart'] : [])]);
      }
      throw new CliError(`Unknown config command ${sub}. Use get or set.`);
    }
    case "open": {
      const target = sub === "db" ? revealCommand(activityFile(paths.authFile)) : sub === "data" ? openFolderCommand(paths.dataDir) : null;
      if (!target) throw new CliError("Use remote-server open data, or remote-server open db.");
      launch(target);
      return done({ command: target }, []);
    }
    default:
      throw new CliError(`Unknown command ${cmd}. Run "remote-server help".`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    const known = e instanceof CliError || e instanceof SettingsError || e instanceof BackupError || e instanceof FixError || e instanceof MaintenanceError || e instanceof PrivateFileError;
    const message = known ? (e as Error).message : `Unexpected error: ${(e as Error).stack ?? String(e)}`;
    if (jsonMode) process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
    else process.stderr.write(message + "\n");
    process.exitCode = 1;
  });
}

export { main };
