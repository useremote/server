// What a running dashboard does for the remote-server CLI (cli/), started from main.ts:
// - With REMOTE_LOG_FILE set, everything it prints goes to that file with a time and level, rotated by size
//   (LOG_MAX_BYTES, LOG_KEEP old files). The CLI sets it when it starts the server in the background.
// - It writes server-status.json beside auth.json every few seconds (origin, pin, connected hosts, memory and CPU),
//   so `remote-server status` can answer without an API, and removes it when it stops.
// - It stops cleanly when the CLI writes { pid, nonce } into dashboard.stop, the nonce being the random one in the
//   folder lock this process holds (data-dir.ts, private to this account). Windows has no SIGTERM a detached process
//   can catch, so this is how `remote-server stop` asks first before it ends the process by force.
// - It runs scheduled backups (backup.ts) and keeps the lan certificate current (tls.ts).
// - When it exits it writes server-exit.json: its pid, exit code and whether it was asked to stop (dashboard.stop,
//   Ctrl+C or a service stop), whatever the code. An exit nobody asked for, or a server-status.json left by a process
//   that died since the computer started, is a crash (cli/lifecycle.ts crashed).
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import { backupDue, createBackup, pruneBackups } from "./backup.ts";
import { readSettings } from "./server-config.ts";
import { lockNonce } from "./data-dir.ts";

export const STATUS_FILE = "server-status.json";
export const STOP_FILE = "dashboard.stop";
export const LOG_FILE = "server.log";
export const START_LOG = "server-start.log";
export const EXIT_FILE = "server-exit.json";

/** How the last server process ended, as it recorded it (or the CLI after ending it by force). */
export type Exit = { pid: number; at: string; code: number; requested: boolean };
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_KEEP = 3;
export const STATUS_EVERY_MS = 5_000;

/** Moves server.log to server.log.1 (and so on) once it passes maxBytes. */
export function rotate(file: string, maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP) {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return;
  }
  if (size < maxBytes) return;
  for (let i = keep; i >= 1; i--) {
    const from = i === 1 ? file : `${file}.${i - 1}`;
    try {
      if (i === keep) rmSync(`${file}.${keep}`, { force: true });
      if (existsSync(from)) renameSync(from, `${file}.${i}`);
    } catch {}
  }
}

/** One log line: ISO time, level, text. The CLI's `logs` command parses this shape. */
export const logLine = (level: "INFO" | "WARN" | "ERROR", text: string, at = new Date()) => `${at.toISOString()} ${level.padEnd(5)} ${text}\n`;

/** Sends stdout and stderr to a size-rotated log file. */
export function installLogFile(file: string) {
  const write = (level: "INFO" | "WARN" | "ERROR") => (chunk: string | Uint8Array, encoding?: unknown, callback?: unknown) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    try {
      rotate(file);
      const lines = text.replace(/\n$/, "").split("\n").map((l) => logLine(level === "ERROR" && /^(warning|\(node:\d+\) warning)/i.test(l) ? "WARN" : level, l));
      appendFileSync(file, lines.join(""), { mode: 0o600 });
    } catch {}
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") (done as () => void)();
    return true;
  };
  process.stdout.write = write("INFO") as typeof process.stdout.write;
  process.stderr.write = write("ERROR") as typeof process.stderr.write;
}

export type Status = {
  pid: number;
  startedAt: string;
  updatedAt: string;
  version: string;
  mode: string;
  origin: string;
  listen: string;
  pin: string | null;
  connected: number;
  rss: number;
  cpu: number;
};

/** Counts paired hosts with an open control connection, from the upgrade requests on /api/host that stay open. */
export function countHosts(server: Server): () => number {
  const open = new Set<object>();
  server.on("upgrade", (req, socket) => {
    if (req.url !== "/api/host") return;
    // A refused upgrade is closed at once; one that is still open a second later is a connected host.
    setTimeout(() => {
      if (socket.destroyed) return;
      open.add(socket);
      socket.once("close", () => open.delete(socket));
    }, 1000).unref();
  });
  return () => open.size;
}

export type ManagedOptions = {
  dataDir: string;
  authFile: string;
  server: Server;
  version: string;
  mode: string;
  origin: string;
  listen: string;
  pin: () => string | null;
  onStop?: () => void;
  /** Reissues the lan certificate if it needs it. Returns why, or "". */
  renewCertificate?: () => string;
};

/** Whether dashboard.stop asks this process (pid and lock nonce) to stop. Exported for tests. */
export function stopRequested(stopFile: string, pid: number, nonce: string | null): boolean {
  if (!nonce) return false;
  let body: { pid?: unknown; nonce?: unknown };
  try {
    body = JSON.parse(readFileSync(stopFile, "utf8")) as typeof body;
  } catch {
    return false;
  }
  return !!body && body.pid === pid && typeof body.nonce === "string" && body.nonce === nonce;
}

/** Starts the status file, the stop watcher and the scheduled jobs. Returns a function that stops them. */
export function startManaged(o: ManagedOptions): () => void {
  const statusFile = join(o.dataDir, STATUS_FILE);
  const stopFile = join(o.dataDir, STOP_FILE);
  const connected = countHosts(o.server);
  const startedAt = new Date().toISOString();
  let lastCpu = process.cpuUsage();
  let lastAt = process.hrtime.bigint();
  const writeStatus = () => {
    const nowCpu = process.cpuUsage();
    const now = process.hrtime.bigint();
    const elapsedUs = Number(now - lastAt) / 1000;
    const used = nowCpu.user - lastCpu.user + nowCpu.system - lastCpu.system;
    lastCpu = nowCpu;
    lastAt = now;
    const status: Status = {
      pid: process.pid, startedAt, updatedAt: new Date().toISOString(), version: o.version, mode: o.mode, origin: o.origin, listen: o.listen,
      pin: o.pin(), connected: connected(), rss: process.memoryUsage().rss, cpu: elapsedUs > 0 ? Math.round((used / elapsedUs) * 1000) / 10 : 0,
    };
    try {
      writeFileSync(statusFile, JSON.stringify(status), { mode: 0o600 });
    } catch {}
  };
  writeStatus();
  const statusTimer = setInterval(writeStatus, STATUS_EVERY_MS);
  statusTimer.unref();

  // Only a stop request naming this process and its lock's nonce counts: a stale file never stops the next server, and
  // only someone who can read the private lock can stop this one.
  let requested = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.prependListener(signal, () => {
    requested = true;
    o.onStop?.();
  });
  const stopTimer = setInterval(() => {
    if (!stopRequested(stopFile, process.pid, lockNonce())) return;
    requested = true;
    rmSync(stopFile, { force: true });
    console.log("Stopping: asked by remote-server stop.");
    o.onStop?.();
    o.server.close();
    o.server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 300).unref();
  }, 500);
  stopTimer.unref();

  let retentionAt = 0;
  const backups = () => {
    let settings;
    try {
      settings = readSettings(o.dataDir).settings;
    } catch (e) {
      console.error(`Scheduled jobs skipped: ${(e as Error).message}`);
      return;
    }
    try {
      const now = new Date();
      const due = backupDue(o.authFile, settings.backups, now);
      if (due) {
        const b = createBackup(o.authFile, "automatic", o.version, now);
        console.log(`Automatic backup ${b.id} created.`);
      }
      if (due || performance.now() >= retentionAt) {
        const removed = pruneBackups(o.authFile, settings.backups.keepDays, now.getTime());
        if (removed.length) console.log(`Deleted ${removed.length} automatic backup(s) older than ${settings.backups.keepDays} days.`);
        retentionAt = performance.now() + 10 * 60_000;
      }
    } catch (e) {
      console.error(`Automatic backup failed: ${(e as Error).message}`);
    }
  };
  const renew = () => {
    try {
      const why = o.renewCertificate?.();
      if (why) console.log(`Certificate reissued with the same key because ${why}.`);
    } catch (e) {
      console.error(`Certificate check failed: ${(e as Error).message}`);
    }
  };
  const jobTimer = setInterval(backups, 60_000).unref();
  const renewTimer = setInterval(renew, 10 * 60_000).unref();
  const firstJobs = setTimeout(() => { backups(); renew(); }, 30_000).unref();

  const stop = () => {
    clearInterval(statusTimer);
    clearInterval(stopTimer);
    clearInterval(jobTimer);
    clearInterval(renewTimer);
    clearTimeout(firstJobs);
    try {
      const current = JSON.parse(readFileSync(statusFile, "utf8")) as { pid?: number };
      if (current.pid === process.pid) rmSync(statusFile, { force: true });
    } catch {}
  };
  process.once("exit", (code) => {
    stop();
    const exit: Exit = { pid: process.pid, at: new Date().toISOString(), code, requested };
    try {
      writeFileSync(join(o.dataDir, EXIT_FILE), JSON.stringify(exit), { mode: 0o600 });
    } catch {}
  });
  return stop;
}
