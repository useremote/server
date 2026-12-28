// Remote Server's checks and repairs, shared by the remote-server CLI (all of them) and the dashboard's owner-only
// /api/diagnostics (diagnostics-routes.ts, the ones that make sense from inside the running server). Every check has the
// shape { id, area, title, status, detail, log, fix? }. `log` is what the check really did (steps.ts), without names,
// addresses or secrets. A fix says whether it needs confirmation or administrator rights; the dashboard only ever runs
// SAFE_FIXES.
//
// This module reads files and runs a few system commands (netstat, tasklist, lsof, PowerShell for the firewall), always
// with hidden windows. It doesn't import config.ts, so it works while server.json is broken.
import { checkDomain, probe, verified } from "./domain-check.ts";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { activityFile, checkActivitySchema, checkAuthSchema, LOCK_FILE, LOCK_STALE_MS } from "./data-dir.ts";
import { listBackups } from "./backup.ts";
import { defaultSettings, lanAddresses, primaryLanAddress, readSettings, resolveNetwork, settingsPath, writeSettings, type ServerSettings } from "./server-config.ts";
import { ensureCertificate, inspectCertificate, currentNames, namesFor, renewalReason } from "./tls.ts";
import { canTrust, localhostTrusted } from "./localhost-certificate.ts";
import { privateHere, redactText, scrub } from "./scrub.ts";
import { answer, finish, note, recorded, step, typed } from "./steps.ts";

export type Status = "pass" | "warn" | "fail" | "skip";
export type Fix = { id: string; label: string; needsConfirmation: boolean; needsAdmin: boolean };
export type Area = "server" | "network" | "data" | "security";
export type Check = { id: string; area: Area; title: string; status: Status; detail: string; /** What it did, line by line. Two spaces in front mean an answer to the line above. */ log?: string[]; fix?: Fix };

/** Fixes the dashboard may run: no administrator rights, no restart, nothing that changes how the server is reached. */
export const SAFE_FIXES = ["reissue-certificate"] as const;

export const FIXES: Record<string, Fix> = {
  "start-server": { id: "start-server", label: "Start", needsConfirmation: false, needsAdmin: false },
  "restart-server": { id: "restart-server", label: "Restart", needsConfirmation: true, needsAdmin: false },
  "reissue-certificate": { id: "reissue-certificate", label: "Reissue", needsConfirmation: false, needsAdmin: false },
  "use-current-address": { id: "use-current-address", label: "Use new address", needsConfirmation: true, needsAdmin: false },
  "reset-settings": { id: "reset-settings", label: "Reset settings", needsConfirmation: true, needsAdmin: false },
  "clear-stale-lock": { id: "clear-stale-lock", label: "Clear", needsConfirmation: true, needsAdmin: false },
  "allow-firewall": { id: "allow-firewall", label: "Allow", needsConfirmation: true, needsAdmin: true },
};

export type Running = { pid: number; startedAt?: string; origin?: string; listen?: string } | null;

export type Context = {
  authFile: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  /** The running server, or null. Inside the server it is the server itself. */
  running: Running;
  /** Called from the dashboard: skips checks only the CLI can do (whether the server runs, the firewall prompt). */
  inServer: boolean;
  version: string;
  /** How a stopped server ended without being asked (cli/lifecycle.ts crashOf), from the CLI only. */
  crash?: { pid: number; at: string; code: number | null; kind: "exited" | "ended" } | null;
};

/** Runs a program with a hidden window. Never throws: a missing program reads as code -1. */
export function run(cmd: string, args: string[], timeoutMs = 8000): Promise<{ code: number; stdout: string; stderr: string }> {
  return step(typed(cmd, args), () => new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : -1) : 0;
      resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  }), answer);
}

const mb = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(0, n / 1024 ** 2).toFixed(1)} MB`);

function settingsOf(ctx: Context): { settings: ServerSettings; error: string } {
  try {
    return { settings: step("Read server.json", () => readSettings(ctx.dataDir), (r) => (r.exists ? "valid" : "not there, using the defaults")).settings, error: "" };
  } catch (e) {
    return { settings: defaultSettings(), error: (e as Error).message };
  }
}

const found = (yes: boolean) => (yes ? "found" : "not there");

// ---------- individual checks ----------

function checkSettings(ctx: Context): Check {
  const { error } = settingsOf(ctx);
  const base = { id: "settings", area: "server" as const, title: "Settings file" };
  if (error) return { ...base, status: "fail", detail: error, fix: FIXES["reset-settings"] };
  return { ...base, status: "pass", detail: existsSync(settingsPath(ctx.dataDir)) ? "No problems found" : "Nothing changed yet, using the defaults" };
}

function checkProcess(ctx: Context): Check {
  const base = { id: "process", area: "server" as const, title: "Server process" };
  note(`Read dashboard.lock and server-status.json before the tests: ${ctx.running ? `process ${ctx.running.pid} runs` : "no server runs"}`);
  if (ctx.running) {
    return { ...base, status: "pass", detail: ctx.running.startedAt ? `Running since ${new Date(ctx.running.startedAt).toLocaleString()}` : "Running" };
  }
  const crash = ctx.crash;
  if (crash) {
    const how = crash.kind === "ended" ? "it crashed or something else ended it" : `it closed by itself with code ${crash.code ?? "unknown"}`;
    return { ...base, status: "fail", detail: `Remote Server stopped unexpectedly: ${how} (${new Date(crash.at).toLocaleString()}). See the logs`, fix: FIXES["start-server"] };
  }
  // Stopped by the person, or not started yet: nothing is wrong.
  return { ...base, status: "skip", detail: "Remote Server isn't running" };
}

function checkLock(ctx: Context): Check {
  const base = { id: "lock", area: "server" as const, title: "Other servers" };
  const guard = join(ctx.dataDir, LOCK_FILE + ".takeover");
  try {
    const age = step(`Look for ${basename(guard)}`, () => Date.now() - statSync(guard).mtimeMs, (ms) => `${Math.round(ms / 1000)} seconds old`);
    if (age > LOCK_STALE_MS && !ctx.running)
      return { ...base, status: "fail", detail: "A server stopped while it was starting, and now none can start", fix: FIXES["clear-stale-lock"] };
  } catch {}
  return { ...base, status: "pass", detail: "No other server uses this data folder" };
}

/** Who listens on a TCP port, as "name (process 123)", or "" when it can't be told. */
export async function portOwner(port: number): Promise<string> {
  if (process.platform === "win32") {
    const net = await run("netstat", ["-ano", "-p", "TCP"]);
    const line = net.stdout.split(/\r?\n/).find((l) => new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, "i").test(l));
    if (line) note(`  ${line.trim().replace(/\s+/g, " ")}`);
    const pid = line?.trim().split(/\s+/).at(-1);
    if (!pid) return "";
    const task = await run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    const name = /^"([^"]+)"/.exec(task.stdout.trim())?.[1];
    return name ? `${name} (process ${pid})` : `process ${pid}`;
  }
  const lsof = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
  const pid = /^p(\d+)/m.exec(lsof.stdout)?.[1];
  const name = /^c(.+)$/m.exec(lsof.stdout)?.[1];
  return pid ? `${name ?? "a program"} (process ${pid})` : "";
}

/** Whether a TCP port can be listened on now: "" when free, or the error code. */
export function tryListen(port: number, host: string): Promise<string> {
  return step(`Listen on ${host}, port ${port}`, () => new Promise<string>((resolve) => {
    const s = createServer();
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    s.listen(port, host, () => s.close(() => resolve("")));
  }), (error) => error || "free");
}

function connects(port: number, host = "127.0.0.1", timeoutMs = 2000): Promise<boolean> {
  return step(`Connect to ${host}, port ${port}`, () => new Promise<boolean>((resolve) => {
    const socket = createConnection({ port, host });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  }), (ok) => (ok ? "connected" : "no connection"));
}

async function checkPort(ctx: Context): Promise<Check> {
  const net = resolveNetwork(settingsOf(ctx).settings, ctx.env);
  const base = { id: "port", area: "network" as const, title: `Port ${net.port}` };
  if (ctx.inServer) {
    note("Already known: this server is listening");
    return { ...base, status: "pass", detail: `Listening on ${net.host}:${net.port}` };
  }
  if (ctx.running) {
    const ok = await connects(net.port, net.host === "0.0.0.0" ? "127.0.0.1" : net.host);
    return ok ? { ...base, status: "pass", detail: `Remote Server is listening on ${net.host}:${net.port}` }
      : { ...base, status: "warn", detail: `Remote Server runs but nothing answers on ${net.host}:${net.port}. Restart it to use the current settings`, fix: FIXES["restart-server"] };
  }
  const error = await tryListen(net.port, net.host);
  if (!error) return { ...base, status: "pass", detail: `Free on ${net.host}` };
  if (error === "EADDRINUSE") {
    const who = await portOwner(net.port);
    return { ...base, status: "fail", detail: `In use by ${who || "another program"}. Stop it, or choose another port in Settings` };
  }
  return { ...base, status: "fail", detail: `Can't listen on ${net.host}:${net.port} (${error})` };
}

function checkDataFolder(ctx: Context): Check {
  const base = { id: "data-folder", area: "data" as const, title: "Data folder" };
  if (!step("Look for the data folder", () => existsSync(ctx.dataDir), found)) return { ...base, status: "warn", detail: `${ctx.dataDir} doesn't exist yet. It is created when the server first starts` };
  const probe = join(ctx.dataDir, `.write-test-${process.pid}`);
  try {
    step("Write a file there, then delete it", () => {
      writeFileSync(probe, "ok", { mode: 0o600 });
      unlinkSync(probe);
    }, () => "worked");
    return { ...base, status: "pass", detail: ctx.dataDir };
  } catch (e) {
    return { ...base, status: "fail", detail: `Can't write to ${ctx.dataDir} (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  }
}

function checkAuth(ctx: Context): Check {
  const base = { id: "auth-file", area: "data" as const, title: "Account data" };
  const file = basename(ctx.authFile);
  if (!step(`Look for ${file}`, () => existsSync(ctx.authFile), found)) return { ...base, status: "pass", detail: "No account data yet. Open the dashboard to create the owner" };
  try {
    step(`Read ${file}`, () => checkAuthSchema(ctx.authFile), () => "this version can read it");
    return { ...base, status: "pass", detail: "No problems found" };
  } catch (e) {
    return { ...base, status: "fail", detail: `${(e as Error).message} Restore a backup in Backups` };
  }
}

function checkDatabase(ctx: Context): Check {
  const base = { id: "database", area: "data" as const, title: "Database" };
  const file = activityFile(ctx.authFile);
  const bytes = step(`Look for ${basename(file)}`, () => (existsSync(file) ? statSync(file).size : 0), (n) => (n ? mb(n) : "not there or empty"));
  if (!bytes) return { ...base, status: "skip", detail: "No activity database yet" };
  try {
    step("Open it to read, and check its layout", () => checkActivitySchema(file), () => "this version can read it");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000");
      const result = step("Ask it PRAGMA quick_check", () => (db.prepare("PRAGMA quick_check").all() as { quick_check: string }[]).map((r) => r.quick_check), (r) => r.slice(0, 3).join("; "));
      if (result.length === 1 && result[0] === "ok") return { ...base, status: "pass", detail: `${mb(bytes)}, no problems found` };
      return { ...base, status: "fail", detail: `Damaged: ${result.slice(0, 3).join("; ")}. Restore a backup in Backups` };
    } finally {
      db.close();
    }
  } catch (e) {
    return { ...base, status: "fail", detail: (e as Error).message };
  }
}

function checkDisk(ctx: Context): Check {
  const base = { id: "disk", area: "server" as const, title: "Disk space" };
  try {
    const free = step("Ask for the free space on the data folder's drive", () => {
      const s = statfsSync(existsSync(ctx.dataDir) ? ctx.dataDir : join(ctx.dataDir, ".."));
      return Number(s.bavail) * Number(s.bsize);
    }, mb);
    if (free < 200 * 1024 ** 2) return { ...base, status: "fail", detail: `${mb(free)} free. Backups and the database need room` };
    if (free < 1024 ** 3) return { ...base, status: "warn", detail: `${mb(free)} free` };
    return { ...base, status: "pass", detail: `${mb(free)} free` };
  } catch (e) {
    return { ...base, status: "skip", detail: `Can't read free space (${(e as Error).message})` };
  }
}

async function checkCertificate(ctx: Context): Promise<Check> {
  const { settings } = settingsOf(ctx);
  const base = { id: "certificate", area: "security" as const, title: "HTTPS certificate" };
  // In proxy mode the tunnel has its own for the public address, tested there. This one is for localhost.
  if (settings.mode !== "lan") {
    if (!canTrust()) return { ...base, status: "skip", detail: "Only used on this computer" };
    return await localhostTrusted(ctx.dataDir) ? { ...base, status: "pass", detail: "Windows trusts the certificate for localhost" }
      : { ...base, status: "skip", detail: "Browsers warn about localhost until Windows trusts its certificate. In Remote Server, choose Trust under Address" };
  }
  const info = step("Read tls/server.crt", () => inspectCertificate(ctx.dataDir), (i) => (i ? `valid until ${i.notAfter.toLocaleDateString()}` : "none that can be read"));
  if (!info) return { ...base, status: "warn", detail: "None yet. It is made when the server starts", fix: FIXES["reissue-certificate"] };
  const reason = step("Compare it with today's date and this computer's addresses", () => renewalReason(info, currentNames(certificateNames(ctx, settings))), (r) => r || "it fits");
  if (reason.includes("expired")) return { ...base, status: "fail", detail: `Expired on ${info.notAfter.toLocaleDateString()}`, fix: FIXES["reissue-certificate"] };
  if (reason) return { ...base, status: "warn", detail: `${reason[0]!.toUpperCase()}${reason.slice(1)}`, fix: FIXES["reissue-certificate"] };
  return { ...base, status: "pass", detail: `Valid until ${info.notAfter.toLocaleDateString()}. Paired devices trust it` };
}

/** The extra certificate names for these settings, the same ones the server issues with (main.ts). */
function certificateNames(ctx: Context, settings: ServerSettings): string[] {
  let origin = "";
  try {
    origin = resolveNetwork(settings, ctx.env).origin;
  } catch {}
  return namesFor(origin, settings.lanAddress);
}

/** The firewall rule names the fix creates. */
export const FIREWALL_RULE = "Remote Server";

/** The PowerShell that reports each of Remote Server's enabled inbound rules and the network profiles in use. */
export const firewallQuery = (name = FIREWALL_RULE) => `$ErrorActionPreference='SilentlyContinue'; ` +
  `$r = @(Get-NetFirewallRule -DisplayName '${name}' | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } | ForEach-Object { ` +
  `$p = $_ | Get-NetFirewallPortFilter; $a = $_ | Get-NetFirewallAddressFilter; $g = $_ | Get-NetFirewallApplicationFilter; ` +
  `@{ ports = @($p.LocalPort | ForEach-Object { [string]$_ }); remote = @($a.RemoteAddress | ForEach-Object { [string]$_ }); ` +
  `program = [Environment]::ExpandEnvironmentVariables([string]$g.Program); profile = [string]$_.Profile } }); ` +
  `$c = @(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory }); ` +
  `ConvertTo-Json -Compress -Depth 4 @{ rules = $r; categories = $c }`;

/**
 * The elevated command that adds the inbound rule: only this server's own program and port, only on private networks,
 * and only from computers on the same local subnet. It also removes the UDP rule of the LAN discovery that Remote
 * Server once had.
 */
export function firewallFixCommand(port: number, program = process.execPath): { cmd: string; args: string[] } {
  const rules = [
    `$ErrorActionPreference='Stop'`,
    `Remove-NetFirewallRule -DisplayName '${FIREWALL_RULE}' -ErrorAction SilentlyContinue`,
    `New-NetFirewallRule -DisplayName '${FIREWALL_RULE}' -Direction Inbound -Action Allow -Program '${program.replaceAll("'", "''")}' -Protocol TCP -LocalPort ${port} -Profile Private -RemoteAddress LocalSubnet | Out-Null`,
    `Remove-NetFirewallRule -DisplayName 'Remote Server discovery' -ErrorAction SilentlyContinue`,
  ].join("; ");
  const encoded = Buffer.from(rules, "utf16le").toString("base64");
  // Start-Process -Verb RunAs shows the UAC prompt; the elevated PowerShell runs hidden and the caller waits for it.
  return {
    cmd: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference='Stop'; $p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'; exit $p.ExitCode`],
  };
}

/** What the rules in Windows mean for this server's port. Null when they can't be read. */
export function judgeFirewall(stdout: string, port: number, program = process.execPath): Pick<Check, "status" | "detail" | "fix"> | null {
  let parsed: { rules?: unknown; categories?: unknown };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    return null;
  }
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);
  const fix = FIXES["allow-firewall"];
  const rules = (list(parsed.rules) as { ports?: unknown; remote?: unknown; program?: unknown; profile?: unknown }[]).map((r) => ({
    ports: list(r.ports).map(String),
    remote: list(r.remote).map((a) => String(a).toLowerCase()),
    ours: String(r.program ?? "").toLowerCase() === program.toLowerCase(),
    anyProgram: ["", "any"].includes(String(r.program ?? "").toLowerCase()),
    private: r.profile === "Private",
  }));
  const open = rules.filter((r) => (r.ours || r.anyProgram) && r.ports.some((p) => p === String(port) || p === "Any"));
  if (!open.length) return { status: "warn", detail: `Your other devices are blocked from port ${port}`, fix };
  // A rule from an older version, or made by hand, that allows more than this server needs.
  if (rules.some((r) => !r.remote.length || r.remote.some((a) => a !== "localsubnet")))
    return { status: "warn", detail: `The rule for port ${port} lets in any address, not just your local network`, fix };
  if (rules.some((r) => !r.ours || !r.private || r.ports.join() !== String(port)))
    return { status: "warn", detail: "The rule allows more than Remote Server on private networks", fix };
  const categories = list(parsed.categories);
  if (categories.length && categories.every((c) => c === "Public"))
    return { status: "warn", detail: "Windows treats this network as public, so other computers are blocked. Set it to private in Windows network settings" };
  return { status: "pass", detail: `Port ${port} is allowed from your local network on private networks` };
}

const readFirewall = async (port: number, exec: typeof run) =>
  judgeFirewall((await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", firewallQuery()], 15000)).stdout, port);

async function checkFirewall(ctx: Context): Promise<Check> {
  const { settings } = settingsOf(ctx);
  const net = resolveNetwork(settings, ctx.env);
  const base = { id: "firewall", area: "network" as const, title: "Windows Firewall" };
  if (process.platform !== "win32") return { ...base, status: "skip", detail: "Not Windows" };
  if (settings.mode !== "lan") return { ...base, status: "skip", detail: "Only other computers on your network need it" };
  return { ...base, ...(await readFirewall(net.port, run) ?? { status: "skip", detail: "Can't read the firewall rules" }) };
}

/**
 * Adds the rule, then reads it back: Windows' prompt can be declined, and the exit code doesn't always say so. Returns
 * what is true afterwards, or throws.
 */
export async function allowFirewall(port: number, exec: typeof run = run): Promise<string> {
  const { cmd, args } = firewallFixCommand(port);
  await exec(cmd, args, 120_000);
  const now = await readFirewall(port, exec);
  if (!now) throw new FixError("Can't read the firewall rules, so it isn't known whether the rule was added.");
  if (now.fix) throw new FixError("The firewall rule wasn't added. Windows asks for administrator approval; choose Yes to allow it.");
  return now.status === "pass" ? `Port ${port} is now allowed on private networks.` : `The rule was added. ${now.detail}.`;
}

async function checkPublicUrl(ctx: Context): Promise<Check> {
  const { settings } = settingsOf(ctx);
  const base = { id: "public-url", area: "network" as const, title: "Public address" };
  if (settings.mode !== "proxy") return { ...base, status: "skip", detail: "Not used" };
  if (!ctx.running) return { ...base, status: "skip", detail: "Start the server to test it" };
  const started = Date.now();
  const r = await checkDomain(settings.publicUrl, probe(ctx.dataDir));
  if (r.state === "connected") return { ...base, status: "pass", detail: `${settings.publicUrl} answered in ${Date.now() - started} ms` };
  if (r.state === "failed") return { ...base, status: "fail", detail: `${r.detail} In Remote Server, choose How to fix under Address` };
  // As a full address, which the log and the report replace.
  const by = r.by.includes(".") ? `https://${r.by}` : r.by;
  // Only a browser gets past a sign-in page, so what counts is that someone's did before.
  if (verified(ctx.dataDir) === settings.publicUrl) return { ...base, status: "pass", detail: `${by} asks people to sign in first` };
  return { ...base, status: "fail", detail: `${settings.publicUrl} was never seen to reach this server, because ${by} asks for a sign-in first. In Remote Server, choose Sign in under Address` };
}

function checkOrigin(ctx: Context): Check {
  const { settings, error } = settingsOf(ctx);
  const base = { id: "origin", area: "network" as const, title: "Dashboard address" };
  if (error) return { ...base, status: "skip", detail: "Fix the settings file first" };
  let net;
  try {
    net = resolveNetwork(settings, ctx.env);
  } catch (e) {
    return { ...base, status: "fail", detail: (e as Error).message };
  }
  if (settings.mode === "lan") {
    const host = new URL(net.origin).hostname;
    const here = step("Ask for this computer's network addresses", () => lanAddresses(), (a) => (a.length ? a.join(", ") : "none"));
    if (host === "localhost") return { ...base, status: "fail", detail: "This computer has no network address. Connect it to your network" };
    if (!here.includes(host) && !net.overridden.includes("REMOTE_ORIGIN")) {
      const now = primaryLanAddress();
      return { ...base, status: "warn", detail: `${host} is no longer this computer's address${now ? ` (now ${now})` : ""}. Paired computers can't reach the server`, fix: now ? FIXES["use-current-address"] : undefined };
    }
  }
  if (ctx.running?.origin && ctx.running.origin !== net.origin)
    return { ...base, status: "warn", detail: `The server still uses ${ctx.running.origin}. Restart it to use ${net.origin}`, fix: ctx.inServer ? undefined : FIXES["restart-server"] };
  return { ...base, status: "pass", detail: net.origin };
}

/** A parse error can quote the file, so it says only that. */
function hasOwner(file: string): boolean {
  const text = readFileSync(file, "utf8");
  try {
    return !!(JSON.parse(text) as { owner?: unknown }).owner;
  } catch {
    throw new Error("isn't valid JSON");
  }
}

function checkOwner(ctx: Context): Check {
  const base = { id: "owner", area: "security" as const, title: "Owner account" };
  try {
    if (step(`Look for an owner in ${basename(ctx.authFile)}`, () => hasOwner(ctx.authFile), found)) return { ...base, status: "pass", detail: "Created" };
  } catch {}
  return { ...base, status: "warn", detail: "Not created yet. Open the dashboard to create it, before anyone else on the network does" };
}

function checkBackups(ctx: Context): Check {
  const base = { id: "backups", area: "data" as const, title: "Backups" };
  try {
    const last = step("List the backups folder", () => listBackups(ctx.authFile), (l) => `${l.length} ${l.length === 1 ? "backup" : "backups"}`)[0];
    if (last) return { ...base, status: "pass", detail: `Last backup ${new Date(last.createdAt).toLocaleString()}` };
    return { ...base, status: "skip", detail: existsSync(ctx.authFile) ? "No backups yet" : "Nothing to back up yet" };
  } catch (e) {
    return { ...base, status: "fail", detail: `Couldn't read the backups folder. ${(e as Error).message}` };
  }
}

// ---------- running and fixing ----------

/** Runs every check, each with the log of what it did. A check that throws reads as failed, never stops the rest. */
export async function runDiagnostics(ctx: Context): Promise<Check[]> {
  const checks: (() => Check | Promise<Check>)[] = [
    () => checkSettings(ctx),
    ...(ctx.inServer ? [] : [() => checkProcess(ctx), () => checkLock(ctx)]),
    () => checkDisk(ctx),
    () => checkPort(ctx),
    () => checkOrigin(ctx),
    () => checkFirewall(ctx),
    () => checkPublicUrl(ctx),
    () => checkCertificate(ctx),
    () => checkDataFolder(ctx),
    () => checkAuth(ctx),
    () => checkDatabase(ctx),
    () => checkBackups(ctx),
    () => checkOwner(ctx),
  ];
  const here = privateHere(ctx.authFile, ctx.env);
  return Promise.all(checks.map(async (c, i) => {
    const lines: string[] = [];
    let check: Check;
    try {
      check = await recorded(lines, async () => c());
    } catch (e) {
      check = { id: `check-${i}`, area: "server", title: "Check", status: "fail", detail: (e as Error).message };
    }
    if (!lines.length) lines.push("Nothing was run");
    lines.push(`Result: ${check.detail}`);
    return { ...check, log: finish(lines, (text) => scrub(text, here)) };
  }));
}

export class FixError extends Error {}

/**
 * Applies a fix other than start and restart, which the CLI does itself. Returns what changed, in a sentence.
 * `onCertificate` lets the running server serve a reissued certificate without a restart.
 */
export async function applyFix(ctx: Context, id: string, onCertificate?: (cert: { key: string; cert: string }) => void): Promise<string> {
  switch (id) {
    case "reissue-certificate": {
      const { settings } = settingsOf(ctx);
      const cert = ensureCertificate(ctx.dataDir, { force: true, extraNames: certificateNames(ctx, settings) });
      onCertificate?.(cert);
      return `Certificate reissued with the same key, valid until ${cert.info.notAfter.toLocaleDateString()}. Paired computers keep working.`;
    }
    case "use-current-address": {
      const { settings } = settingsOf(ctx);
      const now = primaryLanAddress();
      if (!now) throw new FixError("This computer has no network address.");
      writeSettings(ctx.dataDir, { ...settings, lanAddress: now });
      return `The dashboard address is now https://${now}:${settings.port}. Restart the server, then pair computers again with the new address.`;
    }
    case "reset-settings": {
      const file = settingsPath(ctx.dataDir);
      const aside = `${file}.bad-${Date.now()}`;
      if (existsSync(file)) renameSync(file, aside);
      writeSettings(ctx.dataDir, defaultSettings());
      return `Settings are back to their defaults. The old file is ${aside}.`;
    }
    case "clear-stale-lock": {
      if (ctx.running) throw new FixError("The server is running. Stop it first.");
      rmSync(join(ctx.dataDir, LOCK_FILE + ".takeover"), { force: true });
      return "Lock cleared. Start the server again.";
    }
    case "allow-firewall": {
      if (process.platform !== "win32") throw new FixError("Only on Windows.");
      if (ctx.inServer) throw new FixError("Open Remote Server on the server computer and choose Allow there. Windows asks for administrator approval.");
      const { settings } = settingsOf(ctx);
      return allowFirewall(resolveNetwork(settings, ctx.env).port);
    }
    default:
      throw new FixError(`No fix called ${id}.`);
  }
}

// ---------- redaction ----------

const SECRET_KEY = /secret|token|password|hash|credential|cookie|totp|session|nonce|passkey|challenge|private|^key$|apikey|authorization|setupcode|setupurl/i;
const PUBLIC_KEY = /^(pin|fingerprint|id|kind|keepDays|keepRunningWhenClosed)$/;

/** A deep copy with secret fields and secret-looking text removed, for diagnostics exports. */
export function redact(value: unknown, key = ""): unknown {
  if (key && SECRET_KEY.test(key) && !PUBLIC_KEY.test(key)) return value === null || value === undefined || value === "" ? value : "[redacted]";
  if (typeof value === "string") return PUBLIC_KEY.test(key) ? value : redactText(value);
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  return value;
}
