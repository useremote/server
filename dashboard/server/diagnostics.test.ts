import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { allowFirewall, applyFix, firewallFixCommand, FIXES, judgeFirewall, portOwner, redact, runDiagnostics, SAFE_FIXES, type Context } from "./diagnostics.ts";
import { redactText } from "./scrub.ts";
import { recorded } from "./steps.ts";
import { createBackup } from "./backup.ts";
import { writeSettings, defaultSettings } from "./server-config.ts";

const ctx = (dir: string, extra: Partial<Context> = {}): Context => ({ authFile: join(dir, "auth.json"), dataDir: dir, env: {}, running: null, inServer: false, version: "1", ...extra });

test("every check has the shared shape, and a fresh folder needs only the obvious", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-diag-"));
  writeSettings(dir, { ...defaultSettings(), port: 5398 });
  const checks = await runDiagnostics(ctx(dir));
  for (const c of checks) {
    assert.ok(c.id && c.title && c.detail !== undefined, JSON.stringify(c));
    assert.ok(["server", "network", "data", "security"].includes(c.area));
    assert.ok(["pass", "warn", "fail", "skip"].includes(c.status));
    if (c.fix) assert.deepEqual(Object.keys(c.fix).sort(), ["id", "label", "needsAdmin", "needsConfirmation"]);
  }
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.process!.status, "skip", "a server that merely isn't running is no problem");
  assert.equal(by.settings!.status, "pass");
  assert.equal(by.certificate!.status, "skip");
  assert.equal(by.owner!.status, "warn");
  // In the server, the process and lock checks are left out.
  const inside = await runDiagnostics(ctx(dir, { inServer: true, running: { pid: process.pid } }));
  assert.ok(!inside.some((c) => c.id === "process" || c.id === "lock"));
});

test("a broken server.json fails its check and the reset fix recovers it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-diag-"));
  writeFileSync(join(dir, "server.json"), JSON.stringify({ mode: "lan", typo: 1 }));
  const settings = (await runDiagnostics(ctx(dir))).find((c) => c.id === "settings")!;
  assert.equal(settings.status, "fail");
  assert.match(settings.detail, /unknown setting typo/);
  assert.equal(settings.fix!.id, "reset-settings");
  await applyFix(ctx(dir), "reset-settings");
  assert.equal((await runDiagnostics(ctx(dir))).find((c) => c.id === "settings")!.status, "pass");
});

test("the certificate can be repaired and missing or old backups aren't issues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-diag-"));
  writeSettings(dir, { ...defaultSettings("lan"), lanAddress: "10.255.255.10", port: 5399 });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ schema: 4 }));
  let checks = await runDiagnostics(ctx(dir));
  assert.equal(checks.find((c) => c.id === "certificate")!.fix!.id, "reissue-certificate");
  assert.equal(checks.find((c) => c.id === "backups")!.status, "skip");
  assert.equal(checks.find((c) => c.id === "backups")!.fix, undefined);
  let served = "";
  await applyFix(ctx(dir), "reissue-certificate", (c) => (served = c.cert));
  assert.match(served, /BEGIN CERTIFICATE/);
  createBackup(join(dir, "auth.json"), "manual", "1", new Date(2020, 0, 1));
  checks = await runDiagnostics(ctx(dir));
  assert.equal(checks.find((c) => c.id === "certificate")!.status, "pass");
  assert.equal(checks.find((c) => c.id === "backups")!.status, "pass");
  assert.equal(checks.find((c) => c.id === "backups")!.fix, undefined);
  await assert.rejects(applyFix(ctx(dir), "create-backup"), /No fix called/);
  // The address isn't this computer's: the origin check says so and offers the new one.
  assert.equal(checks.find((c) => c.id === "origin")!.status, "warn");
  await assert.rejects(applyFix(ctx(dir), "no-such-fix"), /No fix called/);
});

test("the dashboard may only run fixes that need no administrator, restart or network change", () => {
  for (const id of SAFE_FIXES) {
    assert.equal(FIXES[id]!.needsAdmin, false);
    assert.equal(FIXES[id]!.needsConfirmation, false);
  }
  assert.ok(!(SAFE_FIXES as readonly string[]).includes("allow-firewall"));
  assert.ok(!(SAFE_FIXES as readonly string[]).includes("use-current-address"));
  assert.equal(FIXES["allow-firewall"]!.needsAdmin, true);
});

test("the firewall fix asks Windows for elevation and allows only private networks", () => {
  const { cmd, args } = firewallFixCommand(8443, "C:\\Users\\O'Neil\\node.exe");
  assert.equal(cmd, "powershell.exe");
  const outer = args.join(" ");
  assert.match(outer, /Start-Process -FilePath powershell\.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden/);
  const encoded = /'-EncodedCommand','([^']+)'/.exec(outer)![1]!;
  const inner = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(inner, /New-NetFirewallRule -DisplayName 'Remote Server' -Direction Inbound -Action Allow -Program 'C:\\Users\\O''Neil\\node\.exe' -Protocol TCP -LocalPort 8443 -Profile Private -RemoteAddress LocalSubnet/);
  // LAN discovery was removed: its old UDP rule goes, and none is added.
  assert.match(inner, /Remove-NetFirewallRule -DisplayName 'Remote Server discovery'/);
  assert.doesNotMatch(inner, /UDP/);
});

test("the firewall check wants one rule for this program, port and private networks", () => {
  const good = { ports: ["8443"], remote: ["LocalSubnet"], program: process.execPath.toUpperCase(), profile: "Private" };
  const judge = (rules: unknown, categories: unknown = ["Private"]) => judgeFirewall(JSON.stringify({ rules, categories }), 8443);
  assert.equal(judge([good])!.status, "pass");
  assert.equal(judge(good)!.status, "pass", "PowerShell may unwrap a list of one");
  const wants = (rules: unknown, detail: RegExp) => {
    const r = judge(rules)!;
    assert.deepEqual([r.status, r.fix?.id], ["warn", "allow-firewall"], JSON.stringify(rules));
    assert.match(r.detail, detail);
  };
  wants([], /blocked from port 8443/);
  wants([{ ...good, ports: ["9000"] }], /blocked/);
  wants([{ ...good, program: "C:\\other.exe" }], /blocked/);
  wants([{ ...good, remote: ["Any"] }], /any address/);
  wants([{ ...good, program: "Any" }], /more than/);
  wants([{ ...good, profile: "Any" }], /more than/);
  wants([{ ...good, ports: ["Any"] }], /more than/);
  wants([good, { ...good, program: "Any" }], /more than/);
  const pub = judge([good], ["Public"])!;
  assert.deepEqual([pub.status, pub.fix], ["warn", undefined]);
  assert.equal(judgeFirewall("", 8443), null);
});

test("the firewall fix reports what the rules say afterwards, not the exit code", async () => {
  const good = { ports: ["8443"], remote: ["LocalSubnet"], program: process.execPath, profile: "Private" };
  const fix = (stdout: string, code = 0) => {
    const calls: string[] = [];
    const done = allowFirewall(8443, async (_cmd, args) => (calls.push(args.join(" ")), calls.length === 1 ? { code, stdout: "", stderr: "" } : { code: 0, stdout, stderr: "" }));
    return { done, calls };
  };
  // Declined, yet Start-Process ended with 0.
  await assert.rejects(fix(JSON.stringify({ rules: [], categories: ["Private"] })).done, /wasn't added/);
  await assert.rejects(fix("").done, /isn't known/);
  const ok = fix(JSON.stringify({ rules: [good], categories: ["Private"] }), 1);
  assert.match(await ok.done, /now allowed/);
  assert.match(ok.calls[0]!, /RunAs/);
  assert.match(ok.calls[1]!, /Get-NetFirewallRule/);
  assert.match(await fix(JSON.stringify({ rules: [good], categories: ["Public"] })).done, /rule was added.*public/);
});

test("exports remove secrets and keep what helps", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----";
  const out = redact({
    settings: { mode: "lan", port: 8443, publicUrl: "https://r.example.com", backups: { keepDays: 14 } },
    status: { pin: "_2GbcZKenzrO41npT6fg0QiwldgNvZx_4-hK4sqIi_o", origin: "https://10.0.0.2:8443" },
    auth: { passwordHash: "scrypt$abc", sessions: { a: 1 }, totp: { secret: "JBSWY3DPEHPK3PXP" }, devices: [{ id: "d1", credentialHash: "x" }] },
    token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD",
    logs: [{ text: `key ${pem}` }, { text: "Authorization: Bearer abc.def.ghi" }, { text: "cookie __Host-remote_session=s3cr3t; Path=/" }, { text: "password=hunter2 ok" }],
  }) as Record<string, any>;
  const text = JSON.stringify(out);
  for (const secret of ["scrypt$abc", "JBSWY3DPEHPK3PXP", "MIGHAgEA", "abc.def.ghi", "s3cr3t", "hunter2", "ghp_abcdef"]) assert.ok(!text.includes(secret), secret);
  assert.equal(out.settings.port, 8443);
  assert.equal(out.settings.backups.keepDays, 14);
  assert.equal(out.status.pin, "_2GbcZKenzrO41npT6fg0QiwldgNvZx_4-hK4sqIi_o", "the pin is public");
  assert.equal(out.status.origin, "https://10.0.0.2:8443");
  assert.equal(out.auth.devices[0].id, "d1");
  assert.equal(redactText("a8f3c2d1e4b5a6978877665544332211aabbccddeeff00112233"), "[redacted]");
});

test("every check's log says what it did and how it ended, without names or addresses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-diag-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ schema: 4, owner: { name: "Ada Lovelace", username: "ada" } }));
  writeSettings(dir, { ...defaultSettings("proxy"), port: 5397, publicUrl: "https://remote.invalid" });
  // Without the times: a busy computer can take a millisecond anywhere.
  const lines = (checks: { id: string; log?: string[] }[], id: string) => checks.find((c) => c.id === id)!.log!.map((l) => l.replace(/, \d+ ms$/, ""));
  // Nothing listens there, so the port check asks for a connection and gets none.
  const checks = await runDiagnostics(ctx(dir, { running: { pid: 4242 } }));
  for (const c of checks) {
    assert.doesNotMatch(c.id, /^check-/, `a check threw: ${c.detail}`);
    assert.ok(c.log!.length > 1, c.id);
    assert.match(c.log!.at(-1)!, /^Result: /, c.id);
    assert.doesNotMatch(c.log!.join("\n"), new RegExp(`Ada|Lovelace|remote\\.invalid|(?<![a-z])${userInfo().username}(?![a-z])|${hostname()}`, "i"), c.id);
  }
  assert.match(lines(checks, "process")[0]!, /process 4242 runs$/);
  assert.match(lines(checks, "port").join("|"), /^Read server\.json: valid\|Connect to 127\.0\.0\.1, port 5397: no connection/);
  // The one-time code of the domain check stays out. An address that can't be found is named in no other way either.
  const domain = lines(checks, "public-url").join("|");
  assert.match(domain, /GET https:\/\/\[address\]\/\.well-known\/remote-server\/\[one-time code\]: \w+/);
  assert.match(domain, /Result: \[address\] couldn't be found|Result: \[address\] didn't answer/);
  assert.deepEqual(lines(checks, "owner"), ["Look for an owner in auth.json: found", "Result: Created"]);
  assert.match(lines(checks, "data-folder").join("|"), /^Look for the data folder: found\|Write a file there, then delete it: worked/);
  // A parse error can quote the file.
  writeFileSync(join(dir, "auth.json"), "hunter2-hash {");
  const unread = lines(await runDiagnostics(ctx(dir)), "owner").join("|");
  assert.match(unread, /isn't valid JSON/);
  assert.doesNotMatch(unread, /hunter2/);
  // A check that throws keeps the steps up to there.
  writeFileSync(join(dir, "server.json"), "{ nope");
  const broken = await runDiagnostics(ctx(dir));
  assert.match(lines(broken, "settings")[0]!, /^Read server\.json: .*isn't valid JSON/);
  assert.equal(lines(broken, "settings").at(-1)!.startsWith("Result: "), true);
});

test("who uses a port is told from the one matching line", async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const log: string[] = [];
  try {
    assert.match(await recorded(log, () => portOwner(port)), new RegExp(`process ${process.pid}`));
  } finally {
    server.close();
  }
  if (process.platform !== "win32") return;
  assert.equal(log[0], "$ netstat -ano -p TCP");
  assert.match(log.slice(1, 4).join("|"), new RegExp(`^ {2}(\\d+ lines\\| {2})?.*Exit code 0, \\d+ ms\\| {2}TCP 127\\.0\\.0\\.1:${port} \\S+ LISTENING ${process.pid}$`));
});
