// Installs, starts, upgrades and uninstalls Remote Server silently, on a throwaway Windows runner only: it writes
// %LOCALAPPDATA% and the firewall. CI's "Installer" job runs it.
//   node .github/scripts/installer-test.mjs <Server-Setup.exe>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.platform !== "win32" || process.env.CI !== "true") throw new Error("Only a throwaway CI runner runs this: it installs the app.");
const setup = resolve(process.argv[2] ?? "");
assert.ok(setup.endsWith(".exe") && existsSync(setup), "Give the installer.");

const local = process.env.LOCALAPPDATA;
const serverDir = join(local, "Remote Server");
const data = join(local, "Remote", "dashboard");
const MINUTES = 60_000;
const step = (text) => console.log(`\n== ${text}`);

/** Runs a program to its end. No output is piped, so a server it leaves running can't hold this open. */
function run(exe, args, options = {}) {
  const r = spawnSync(exe, args, { stdio: "ignore", timeout: 6 * MINUTES, ...options });
  assert.equal(r.status, 0, `${exe} ${args.join(" ")} gave ${r.status ?? r.error?.message ?? r.signal}`);
}
const install = (...more) => run(setup, ["/S", ...more]);
// `_?=` keeps the uninstaller from handing over to a copy and returning early. NSIS needs it last and unquoted.
const uninstall = (dir) => run(join(dir, "uninstall.exe"), ["/S", `_?=${dir}`], { windowsVerbatimArguments: true, argv0: `"${join(dir, "uninstall.exe")}"` });

/** One CLI command of the installed Remote Server, with its bundled Node. */
function cli(...args) {
  const r = spawnSync(join(serverDir, "node", "node.exe"), [join(serverDir, "server", "apps", "server", "cli", "main.ts"), ...args, "--json"], {
    encoding: "utf8", timeout: 3 * MINUTES,
  });
  const line = (r.stdout ?? "").trim().split(/\r?\n/).reverse().find((l) => l.startsWith("{"));
  assert.ok(line, `${args.join(" ")} gave no answer: ${r.stderr ?? r.error?.message}`);
  const answer = JSON.parse(line);
  assert.equal(answer.ok, true, `${args.join(" ")}: ${answer.error}`);
  return answer;
}

async function running(what) {
  const status = cli("status");
  assert.equal(status.state, "running", `${what}: the server is ${status.state}`);
  const page = await fetch(status.origin);
  assert.equal(page.status, 200, `${what}: ${status.origin} answered ${page.status}`);
  console.log(`Running at ${status.origin}, process ${status.pid}.`);
  return status;
}

const firewallRule = () => spawnSync("netsh", ["advfirewall", "firewall", "show", "rule", "name=Remote Server"], { stdio: "ignore" }).status === 0;
const backups = () => readdirSync(join(data, "backups")).filter((f) => f.endsWith(".rsbak"));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

step("Install and start Remote Server");
install();
assert.ok(existsSync(join(serverDir, "Remote Server.exe")), "the app is installed");
// A build from dev says so in its shortcut and in Add or Remove Programs, in the same folder as any other build.
const named = /-dev\.\d+-x64\.exe$/.test(setup) ? "Remote Server (Dev)" : "Remote Server";
const listed = (key) => spawnSync("reg", ["query", `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`, "/v", "DisplayName"], { encoding: "utf8" }).stdout.trim().split("REG_SZ").pop().trim();
const shortcut = (name) => existsSync(join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", `${name}.lnk`));
assert.equal(listed("Remote Server"), named);
assert.ok(shortcut(named), "the Start menu shortcut has the app's name");
// What the app asks first, with no data folder yet.
assert.equal(cli("status").state, "stopped", "a new install answers before it is set up");
cli("setup", "--mode", "local", "--start");
let first = await running("after install");
// The Owner account is made the way the setup page does it, so there is something to back up and to lose.
const owner = { name: "Owner", username: "owner", password: randomUUID() };
const made = await fetch(`${first.origin}/api/auth/setup/password`, {
  method: "POST", headers: { "content-type": "application/json", origin: first.origin }, body: JSON.stringify({ ...owner, setupCode: first.setupCode }),
});
assert.ok(made.ok, `the Owner account: ${made.status} ${await made.text()}`);
cli("backup", "create");
const [backup] = backups();
assert.ok(backup, "the backup is in the data folder");

step("An update whose installer fails reopens the app, which starts the server again");
const app = join(serverDir, "Remote Server.exe");
cli("stop", "--remember");
run(app, ["--watch-update", join(local, "no-such-installer.exe"), app]);
for (let i = 0; i < 60 && cli("status").state !== "running"; i++) await wait(2000);
await running("after a failed update");
assert.ok(!existsSync(join(data, "resume.json")), "the note is gone once the server is ready");
run("taskkill", ["/F", "/IM", "Remote Server.exe"]);
first = cli("status");

step("Upgrade Remote Server while it runs");
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const startsWithWindows = () => spawnSync("reg", ["query", runKey, "/v", "Remote Server"], { stdio: "ignore" }).status === 0;
run("reg", ["add", runKey, "/v", "Remote Server", "/d", `"${app}" --minimized`, "/f"]);
run("netsh", ["advfirewall", "firewall", "add", "rule", "name=Remote Server", "dir=in", "action=allow", "protocol=TCP", `localport=${new URL(first.origin).port}`]);
install("/UPDATE");
const upgraded = await running("after the upgrade");
assert.notEqual(upgraded.pid, first.pid, "the old server was stopped and a new one started");
assert.ok(firewallRule(), "an upgrade keeps the firewall rule");
assert.ok(startsWithWindows(), "an upgrade keeps Start with Windows");
assert.ok(backups().includes(backup), "an upgrade keeps backups");
const signIn = await fetch(`${upgraded.origin}/api/auth/login/password`, {
  method: "POST", headers: { "content-type": "application/json", origin: upgraded.origin }, body: JSON.stringify(owner),
});
assert.ok(signIn.ok, `the Owner signs in after the upgrade: ${signIn.status}`);

step("Uninstall Remote Server silently");
uninstall(serverDir);
assert.ok(!existsSync(join(serverDir, "node", "node.exe")), "the files are gone");
assert.ok(!alive(upgraded.pid), "the server was stopped");
await assert.rejects(fetch(upgraded.origin), "nothing answers any more");
assert.ok(!firewallRule(), "the firewall rule is removed");
assert.ok(!startsWithWindows(), "Start with Windows is removed");
assert.ok(existsSync(join(data, "auth.json")) && backups().includes(backup), "a silent uninstall never deletes accounts or backups");

console.log("\nThe installer passed.");
process.exit(0);
