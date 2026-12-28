// Runs the real CLI against a temporary data folder: setup, start, status, backup and restore while running, stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { markdown, namesIn, scrub } from "./report.ts";
import { allowThroughFirewall, parseArgs, parseLog, setSetting } from "./main.ts";
import { autostartPlan, EXPLORER, RUNDLL32, openFileCommand, openFolderCommand, openWithCommand, resourcePercents, revealCommand, signInCommand, RUN_KEY } from "./system.ts";
import { defaultSettings } from "../dashboard/server/server-config.ts";
import { crashOf, followedAddress, freePort, nextAddress, lockHolder, parseElapsed, processInfo, sameServer, stopServer, CliError } from "./lifecycle.ts";
import { holdMaintenance } from "../dashboard/server/maintenance.ts";
import { stopRequested } from "../dashboard/server/managed.ts";

const cli = fileURLToPath(new URL("./main.ts", import.meta.url));
const PORT = 5394;

function rs(dir: string, ...args: string[]): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args, "--json", "--data-dir", dir], { windowsHide: true, env: { ...process.env, REMOTE_AUTH_FILE: "" } }, (_e, stdout) => {
      resolve(JSON.parse(stdout.trim().split("\n").at(-1)!));
    });
  });
}

test("start, status, backup and restore while running, stop", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  const setup = await rs(dir, "setup", "--mode", "local", "--port", String(PORT));
  assert.equal(setup.ok, true);
  assert.equal(setup.origin, `https://localhost:${PORT}`);
  const stopped = await rs(dir, "status");
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.cpuPercent, null);
  assert.equal(stopped.memoryPercent, null);
  assert.ok(stopped.diskPercent > 0 && stopped.diskPercent <= 100, "the data drive's use is known while stopped");

  const started = await rs(dir, "start");
  assert.equal(started.ok, true, started.error);
  assert.equal(started.status.origin, `https://localhost:${PORT}`);
  try {
    const res = await fetch(`http://localhost:${PORT}/api/auth/session`);
    assert.equal((await res.json() as { setupNeeded: boolean }).setupNeeded, true);
    const status = await rs(dir, "status");
    assert.equal(status.state, "running");
    assert.equal(status.pid, started.status.pid);
    // Resources are three percentages of this computer and nothing more.
    for (const key of ["cpuPercent", "memoryPercent", "diskPercent"]) assert.ok(status[key] >= 0 && status[key] <= 100, key);
    assert.ok(!("memoryBytes" in status) && !("systemMemoryBytes" in status));
    // No Owner yet: status shows the setup code and the address that carries it in the fragment.
    assert.match(status.setupCode, /^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
    assert.equal(status.setupUrl, `https://localhost:${PORT}/#setup=${status.setupCode}`);
    // Browsers use https, tunnels and paired computers keep using http, and nothing is trusted unless someone asks for it.
    assert.deepEqual(status.local, { url: `https://localhost:${PORT}`, plain: `http://localhost:${PORT}`, trusted: false, canTrust: process.platform === "win32" });
    assert.equal(readFileSync(join(dir, "setup-secret"), "utf8").trim(), status.setupCode);

    // The lock names the server well enough to tell it from a process that later gets its pid.
    const holder = lockHolder(dir)!;
    assert.equal(holder.pid, status.pid);
    assert.match(holder.nonce, /^[0-9a-f]{32}$/);
    assert.ok(sameServer(holder, processInfo(holder.pid)), "the live server matches its lock");
    assert.ok(!sameServer(holder, processInfo(process.pid)), "another node process doesn't");
    // A stop request without the lock's nonce (the old bare pid, or a guess) is ignored.
    writeFileSync(join(dir, "dashboard.stop"), String(holder.pid));
    writeFileSync(join(dir, "dashboard.stop"), JSON.stringify({ pid: holder.pid, nonce: "0".repeat(32) }));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await rs(dir, "status")).state, "running", "a wrong stop request is ignored");

    // While a restore holds the maintenance lock, nothing else restores or starts.
    const busy = holdMaintenance(dir, "restoring a backup");
    try {
      const refused = await rs(dir, "backup", "restore", "remote-nope", "--yes");
      assert.equal(refused.ok, false);
    } finally {
      busy();
    }
    assert.equal(status.pin, null);
    assert.equal((await rs(dir, "start")).already, true, "a second start finds the running server");

    // Account data to back up.
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ schema: 4, owner: null, marker: "before" }));
    const made = await rs(dir, "backup", "create");
    assert.equal(made.ok, true, made.error);
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ schema: 4, owner: null, marker: "after" }));
    assert.equal((await rs(dir, "backup", "restore", made.backup.id)).ok, false, "restoring a running server needs confirmation");
    const restored = await rs(dir, "backup", "restore", made.backup.id, "--yes");
    assert.equal(restored.ok, true, restored.error);
    assert.equal(restored.restarted, true);
    assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")).marker, "before");
    const list = (await rs(dir, "backup", "list")).backups as { kind: string }[];
    assert.deepEqual(list.map((b) => b.kind).sort(), ["before-restore", "manual"]);
    assert.equal((await rs(dir, "status")).state, "running");

    // Force Quit while a restore runs: the data is restored in full, and the server stays down until the next start.
    const quit = join(dir, "app.quit");
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ schema: 4, owner: null, marker: "after" }));
    writeFileSync(quit, "{}");
    utimesSync(quit, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const left = await rs(dir, "backup", "restore", made.backup.id, "--yes");
    assert.match(left.error, /was restored, but Remote Server didn't start again.*Force Quit/);
    assert.equal(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")).marker, "before");
    assert.equal((await rs(dir, "status")).state, "stopped");
    utimesSync(quit, new Date(), new Date());
    assert.equal((await rs(dir, "start")).ok, true, "a command that begins later starts it");

    const logs = await rs(dir, "logs", "20");
    assert.ok(logs.entries.some((e: { text: string }) => e.text.includes(`https://localhost:${PORT}`)));
  } finally {
    const stopped = await rs(dir, "stop");
    assert.equal(stopped.ok, true);
    assert.equal(stopped.forced, false, "it stopped when asked, with the lock's nonce");
  }
  assert.equal((await rs(dir, "status")).state, "stopped");
  assert.equal((await rs(dir, "stop")).stopped, false);
  assert.ok(!existsSync(join(dir, "dashboard.lock")), "a clean stop releases the lock");
  await assert.rejects(fetch(`http://localhost:${PORT}/`));
});

test("a server that ends without being asked is reported, and a new start clears it", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-crash-"));
  assert.equal((await rs(dir, "setup", "--mode", "local", "--port", String(PORT + 1))).ok, true);
  assert.equal((await rs(dir, "status")).stoppedUnexpectedly, false, "never started");
  const started = await rs(dir, "start");
  assert.equal(started.ok, true, started.error);
  // Ended from outside, as a crash or Task Manager would: no exit record, its status file left behind.
  process.kill(started.status.pid, "SIGKILL");
  const until = Date.now() + 20_000;
  let status = await rs(dir, "status");
  while (status.state !== "stopped" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    status = await rs(dir, "status");
  }
  assert.equal(status.state, "stopped");
  assert.equal(status.stoppedUnexpectedly, true);
  assert.equal(status.lastCrash.kind, "ended");
  assert.equal((await rs(dir, "diagnose")).checks.find((c: { id: string }) => c.id === "process").detail.includes("stopped unexpectedly"), true);
  const again = await rs(dir, "start");
  assert.equal(again.ok, true, again.error);
  const running = await rs(dir, "status");
  assert.equal(running.stoppedUnexpectedly, false);
  assert.equal(running.lastCrash.pid, started.status.pid, "a new start keeps what the crash was");
  assert.equal((await rs(dir, "stop")).ok, true);
  const stopped = await rs(dir, "status");
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.stoppedUnexpectedly, false, "a stop that was asked for is not a crash");
  const exit = JSON.parse(readFileSync(join(dir, "server-exit.json"), "utf8"));
  assert.equal(exit.requested, true);
  assert.equal(exit.code, 0);
});

test("crash rules: an exit nobody asked for, or a status file whose process died since the computer started", () => {
  const dead = () => false, living = () => true;
  const booted = Date.parse("2026-12-19T08:00:00Z"), after = "2026-12-19T09:00:00.000Z", before = "2026-12-19T07:00:00.000Z";
  assert.equal(crashOf(null, null, booted, dead), null, "nothing recorded: never started");
  assert.equal(crashOf({ pid: 5, requested: true, code: 0, at: after }, null, booted, dead), null);
  assert.equal(crashOf({ pid: 5, requested: true, code: 1, at: after }, null, booted, dead), null, "asked to stop, whatever the code");
  assert.deepEqual(crashOf({ pid: 5, requested: false, code: 1, at: after }, null, booted, dead), { pid: 5, at: after, code: 1, kind: "exited" });
  assert.deepEqual(crashOf(null, { pid: 7, updatedAt: after }, booted, dead), { pid: 7, at: after, code: null, kind: "ended" }, "ended from outside");
  assert.equal(crashOf(null, { pid: 7, updatedAt: before }, booted, dead), null, "left by a restart or sign-out");
  assert.equal(crashOf({ pid: 5, requested: false, code: 1, at: before }, null, booted, dead), null, "an exit from before the restart");
  assert.equal(crashOf(null, { pid: 7, updatedAt: after }, booted, living), null, "still being written");
  assert.equal(crashOf({ pid: 7, requested: true, code: -1, at: after }, { pid: 7, updatedAt: after }, booted, dead), null, "the CLI ended it and said so");
});

test("setup without --port steps over a port another program holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-port-"));
  const busy = createServer();
  await new Promise<void>((r) => busy.listen(PORT + 4, "127.0.0.1", r));
  try {
    assert.equal((await rs(dir, "config", "set", "port", String(PORT + 4))).ok, true);
    const setup = await rs(dir, "setup", "--mode", "local", "--firewall");
    assert.equal(setup.settings.port, await freePort(PORT + 5, ["127.0.0.1"]));
    assert.ok(setup.settings.port > PORT + 4);
    // Nothing to open for this computer only, so Windows is never asked.
    assert.deepEqual(setup.firewall, { state: "skipped", detail: "" });
    assert.equal((await rs(dir, "setup", "--mode", "local", "--at-sign-in", "maybe")).ok, false);
  } finally {
    busy.close();
  }
});

test("the firewall rule is added only when missing, and a declined prompt is reported", async () => {
  const fix = { id: "allow-firewall", label: "Allow", needsConfirmation: true, needsAdmin: true };
  const check = (status: "pass" | "warn", detail = "", withFix = false) => ({ id: "firewall", area: "network" as const, title: "Windows Firewall", status, detail, fix: withFix ? fix : undefined });
  const run = async (checks: ReturnType<typeof check>[], apply = async () => {}) => {
    let asked = 0;
    const result = await allowThroughFirewall(async () => checks.shift(), () => (asked++, apply()));
    return { ...result, asked };
  };
  assert.deepEqual(await run([check("pass")]), { state: "allowed", detail: "", asked: 0 });
  assert.deepEqual(await run([check("warn", "blocked", true), check("pass")]), { state: "allowed", detail: "", asked: 1 });
  assert.deepEqual(await run([check("warn", "blocked", true), check("warn", "blocked", true)], async () => { throw new Error("declined"); }),
    { state: "blocked", detail: "blocked", asked: 1 });
  assert.deepEqual(await run([check("warn", "public network")]), { state: "blocked", detail: "public network", asked: 0 });
});

test("a new network address is followed and remembered", () => {
  const here = ["192.168.1.30"];
  assert.equal(followedAddress("192.168.1.20", here, "192.168.1.30"), "");
  assert.equal(followedAddress("192.168.1.30", here, "192.168.1.30"), "192.168.1.30");
  assert.equal(followedAddress("192.168.1.20", ["203.0.113.5"], "203.0.113.5"), "192.168.1.20", "never moves to a public address");
  assert.equal(followedAddress("", here, "192.168.1.30"), "");
  const first = nextAddress(null, "192.168.1.20");
  assert.deepEqual(first, { current: "192.168.1.20", previous: null });
  const moved = nextAddress(first, "192.168.1.30");
  assert.deepEqual(moved, { current: "192.168.1.30", previous: "192.168.1.20" });
  assert.equal(nextAddress(moved, "localhost"), moved, "off the network changes nothing");
  assert.deepEqual(nextAddress(moved, "192.168.1.40"), { current: "192.168.1.40", previous: "192.168.1.20" });
  assert.deepEqual(nextAddress(moved, "192.168.1.20"), { current: "192.168.1.20", previous: null });
});

test("the report replaces secrets, names and addresses", () => {
  const names = namesIn({ owner: { name: "Ada Lovelace", username: "ada", passwordHash: "x" }, devices: [{ name: "Attic-PC", host: "192.168.1.9" }] });
  assert.deepEqual([...names].sort(), ["192.168.1.9", "Ada Lovelace", "Attic-PC", "ada"]);
  const text = scrub([
    "Ada Lovelace (ada) opened Attic-PC from 192.168.1.44 at 09:12:05",
    "C:\\Users\\grace\\AppData\\Local\\Remote and C:/Users/grace/x, mail ada@example.com",
    "https://remote.example.com:8443/x https://localhost:5173 fe80::1c2b:3a4d 127.0.0.1",
    "LIVINGROOM grace token=abc123 https://192.168.1.20:5173/#setup=ABCD-EFGH version 0.1.0",
    "Adaptive sync stays",
  ].join("\n"), { computer: "LivingRoom", user: "grace", home: "C:\\Users\\grace", names });
  for (const secret of ["Ada", "Lovelace", "Attic", "grace", "192.168", "example.com", "fe80", "abc123", "ABCD-EFGH", "LIVINGROOM"]) {
    assert.doesNotMatch(text, new RegExp(`(?<![A-Za-z])${secret}(?![a-z])`), secret);
  }
  for (const kept of ["09:12:05", "127.0.0.1", "https://localhost:5173", "Adaptive sync stays", "version 0.1.0"]) assert.ok(text.includes(kept), kept);
});

test("diagnose report is Markdown with the problem and no names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-report-"));
  writeFileSync(join(dir, "server.json"), "{ nope");
  const report = await rs(dir, "diagnose", "report");
  assert.equal(report.ok, true);
  assert.match(report.markdown, /^# Remote Server report\n\nWhat I was trying to do: /);
  assert.match(report.markdown, /## Problem/);
  assert.doesNotMatch(report.markdown, new RegExp(hostname(), "i"));
  assert.ok(markdown({ version: "1", channel: "stable", state: "running", mode: "lan", port: 1, origin: "", atSignIn: true, daily: true, problems: [], checks: [], log: [] }).includes("All passed."));
});

test("an upgrade stops the server and starts it again only if it was running", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-upgrade-"));
  assert.equal((await rs(dir, "setup", "--mode", "local", "--port", String(PORT + 6), "--start")).ok, true);
  try {
    assert.equal((await rs(dir, "stop", "--remember")).stopped, true);
    // A second stop, as the uninstaller and installer of one upgrade both ask, keeps what the first noted.
    assert.equal((await rs(dir, "stop", "--remember")).stopped, false);
    // A start that fails keeps the note, so it is tried again.
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(PORT + 6, "127.0.0.1", resolve));
    try {
      assert.equal((await rs(dir, "resume")).ok, false);
    } finally {
      busy.close();
    }
    assert.equal((await rs(dir, "resume")).started, true);
    assert.equal((await rs(dir, "status")).state, "running");
    assert.equal((await rs(dir, "resume")).started, false);
  } finally {
    await rs(dir, "stop");
  }
  await rs(dir, "stop", "--remember");
  assert.equal((await rs(dir, "resume")).started, false, "it wasn't running");
  assert.equal((await rs(dir, "start")).ok, true);
  await rs(dir, "stop", "--remember");
  await rs(dir, "stop");
  assert.equal((await rs(dir, "resume")).started, false, "a stop asked for cancels the upgrade's start");
});

test("errors come back as JSON with ok false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  writeFileSync(join(dir, "server.json"), JSON.stringify({ mode: "proxy" }));
  const r = await rs(dir, "start");
  assert.equal(r.ok, false);
  assert.match(r.error, /proxy mode needs publicUrl/);
  assert.match((await rs(dir, "nope")).error, /Unknown command/);
  assert.match((await rs(dir, "config", "set", "port", "99999")).error, /server.json|port/);
});

test("config set applies a mode switch's follow-on settings", () => {
  const lan = setSetting(defaultSettings(), "mode", "lan");
  assert.equal(lan.discovery, true);
  const proxy = setSetting({ ...defaultSettings(), publicUrl: "https://r.example.com" }, "mode", "proxy");
  assert.deepEqual([proxy.trustProxy, proxy.discovery, proxy.lanAddress], [true, false, ""]);
  assert.equal(setSetting(defaultSettings(), "backups.keepDays", "30").backups.keepDays, 30);
  assert.equal(setSetting(defaultSettings(), "startup.atSignIn", "on").startup.atSignIn, true);
  assert.throws(() => setSetting(defaultSettings(), "mode", "proxy"), /publicUrl/);
  assert.throws(() => setSetting(defaultSettings(), "colour", "red"), /Unknown setting/);
});

test("resources are percentages of the whole computer", () => {
  // 150% of one core on 8 cores; 1 GiB of 16 GiB; 600 of 1000 blocks used.
  assert.deepEqual(resourcePercents({ cpu: 150, rss: 1024 ** 3 }, 8, 16 * 1024 ** 3, { blocks: 1000, bfree: 400 }),
    { cpuPercent: 18.8, memoryPercent: 6.3, diskPercent: 60 });
  assert.deepEqual(resourcePercents(null, 8, 1, null), { cpuPercent: null, memoryPercent: null, diskPercent: null });
  assert.equal(resourcePercents({ cpu: 900, rss: 1 }, 4, 1, null).cpuPercent, 100, "never over 100");
  assert.equal(resourcePercents({ cpu: 1, rss: 1 }, 0, 0, { blocks: 0, bfree: 0 }).memoryPercent, null, "nothing to divide by");
});

test("arguments and log lines", () => {
  assert.deepEqual(parseArgs(["backup", "restore", "x", "--yes", "--data-dir=C:\\d"]).flags.values, { "data-dir": "C:\\d" });
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option/);
  for (const asked of [["--help"], ["-h"], ["setup", "--mode", "lan", "--help"]]) assert.equal(parseArgs(asked).words[0], "help");
  assert.deepEqual(parseArgs(["--version"]).words, ["version"]);
  const entries = parseLog("2026-12-18T10:00:00.000Z INFO  Started\n2026-12-18T10:00:01.000Z ERROR Boom\n    at x\n");
  assert.deepEqual(entries, [{ at: "2026-12-18T10:00:00.000Z", level: "info", text: "Started" }, { at: "2026-12-18T10:00:01.000Z", level: "error", text: "Boom\n    at x" }]);
});

// These build the commands without running them: nothing opens on the machine running the tests.
test("show in folder, open and open with commands per platform", () => {
  const db = "C:\\Data\\auth.json.activity.sqlite";
  assert.deepEqual(revealCommand(db, "win32"), { cmd: EXPLORER(), args: [`/select,${db}`] });
  assert.deepEqual(revealCommand("/home/a/db.sqlite", "darwin"), { cmd: "open", args: ["-R", "/home/a/db.sqlite"] });
  assert.deepEqual(revealCommand("/home/a/db.sqlite", "linux"), { cmd: "xdg-open", args: ["/home/a"] });
  assert.deepEqual(openFolderCommand("C:\\Data", "win32"), { cmd: EXPLORER(), args: ["C:\\Data"] });
  assert.deepEqual(openFileCommand(db, "win32"), { cmd: EXPLORER(), args: [db] });
  assert.deepEqual(openFileCommand("/a/b", "linux"), { cmd: "xdg-open", args: ["/a/b"] });
  assert.ok(/^[A-Za-z]:\\/.test(EXPLORER()) && RUNDLL32().toLowerCase().endsWith("\\system32\\rundll32.exe"));
  assert.deepEqual(openWithCommand(db), { cmd: RUNDLL32(), args: ["shell32.dll,OpenAs_RunDLL", db] });
});

test("start at sign-in: the app when it called, the CLI otherwise", () => {
  assert.deepEqual(signInCommand({ REMOTE_SERVER_APP: "C:\\Apps\\Remote Server.exe" }, "cli.ts", true), ["C:\\Apps\\Remote Server.exe", "--autostart", "--minimized"]);
  assert.deepEqual(signInCommand({}, "cli.ts", true), [process.execPath, "cli.ts", "start"]);
  const on = autostartPlan(true, ["C:\\Apps\\Remote Server.exe", "--autostart"], "win32");
  assert.deepEqual(on, { kind: "registry", args: ["add", RUN_KEY, "/v", "Remote Server", "/t", "REG_SZ", "/d", '"C:\\Apps\\Remote Server.exe" --autostart', "/f"] });
  assert.deepEqual(autostartPlan(false, [], "win32"), { kind: "registry", args: ["delete", RUN_KEY, "/v", "Remote Server", "/f"] });
  const linux = autostartPlan(true, ["/usr/bin/node", "/opt/cli.ts", "start"], "linux", "/home/a");
  assert.equal(linux.kind, "file");
  assert.match((linux as { body: string }).body, /Exec=\/usr\/bin\/node \/opt\/cli\.ts start/);
  assert.match((autostartPlan(true, ["/x"], "darwin", "/Users/a") as { path: string }).path, /LaunchAgents[\\/]dev\.remote\.server\.plist$/);
});

test("start is refused while a restore holds the maintenance lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  assert.equal((await rs(dir, "setup", "--mode", "local", "--port", String(PORT + 1))).ok, true);
  const release = holdMaintenance(dir, "restoring a backup");
  try {
    const r = await rs(dir, "start");
    assert.equal(r.ok, false);
    assert.match(r.error, /busy restoring a backup/);
  } finally {
    release();
  }
});

test("stop never ends a process that only has the server's old pid", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  // Another program that now has the pid the lock names (the server crashed and the pid was reused).
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true, stdio: "ignore" });
  await new Promise((r) => other.once("spawn", r));
  try {
    writeFileSync(join(dir, "dashboard.lock"), JSON.stringify({
      pid: other.pid, host: hostname(), nonce: "a".repeat(32), startedAt: new Date().toISOString(),
      processStartedAt: Date.now(), entry: join(dir, "dashboard", "server", "main.ts"),
    }));
    await assert.rejects(stopServer({ dataDir: dir, authFile: join(dir, "auth.json") }, 300), (e: Error) => e instanceof CliError && /can't confirm/.test(e.message));
    assert.equal(other.exitCode, null);
    assert.ok(!other.killed);
    process.kill(other.pid!, 0); // Still alive.
  } finally {
    other.kill();
  }
});

test("identity checks: elapsed times, matching starts and entries, stop requests", () => {
  assert.equal(parseElapsed("05:07"), 307);
  assert.equal(parseElapsed("1:02:03"), 3723);
  assert.equal(parseElapsed("2-01:00:00"), 2 * 86400 + 3600);
  assert.equal(parseElapsed("nope"), null);
  const entry = process.platform === "win32" ? "C:\\r\\dashboard\\server\\main.ts" : "/r/dashboard/server/main.ts";
  const lock = { processStartedAt: 1_000_000, entry };
  assert.ok(sameServer(lock, { startedAt: 1_000_400, command: `node ${entry}` }));
  assert.ok(!sameServer(lock, { startedAt: 1_000_000 + 60_000, command: `node ${entry}` }), "started at another time");
  assert.ok(!sameServer(lock, { startedAt: 1_000_000, command: "node other.js" }), "another program");
  assert.ok(!sameServer({ processStartedAt: null, entry }, { startedAt: 1, command: entry }), "an old lock without identity is never matched");
  assert.ok(!sameServer(lock, null), "unknown process");

  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  const file = join(dir, "dashboard.stop");
  writeFileSync(file, "123");
  assert.ok(!stopRequested(file, 123, "n".repeat(32)), "a bare pid isn't a stop request");
  writeFileSync(file, JSON.stringify({ pid: 123, nonce: "x" }));
  assert.ok(!stopRequested(file, 123, "n".repeat(32)));
  writeFileSync(file, JSON.stringify({ pid: 124, nonce: "n".repeat(32) }));
  assert.ok(!stopRequested(file, 123, "n".repeat(32)));
  writeFileSync(file, JSON.stringify({ pid: 123, nonce: "n".repeat(32) }));
  assert.ok(stopRequested(file, 123, "n".repeat(32)));
  assert.ok(!stopRequested(file, 123, null), "a process holding no lock can't be asked");
});

test("status answers on a new install, before the data folder exists", () => {
  const root = mkdtempSync(join(tmpdir(), "remote-fresh-"));
  try {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url)), "status", "--json", "--data-dir", join(root, "Remote", "dashboard")], { encoding: "utf8" });
    const s = JSON.parse(r.stdout);
    assert.equal(s.state, "stopped", r.stdout);
    assert.ok(s.setupCode);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
