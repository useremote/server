// Local Windows integration test against a real desktop. Use a dedicated test session because it moves the cursor.
// Build the dashboard, then build the debug host in the Remote Connect checkout (connect-dir.ts) with remote-engine.exe beside it.
//
// Not runnable now: it drove the host window through WebView2's debugging port, and the window is native
// (Remote Connect's view). The window steps need a native driver before this runs again.
// The host starts without a dashboard or credential. Add device supplies the address and code for the first pairing.
// The browser decodes the real desktop. Input moves the real cursor. No video is recorded.
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import { connectDir } from "./connect-dir.ts";

assert.fail("desktop-flow drove the old webview window. The host window is native now, so this script needs a native driver first.");
assert.ok(!process.env.REMOTE_HOST_EXE, "Use the repository's debug host for test data isolation.");
const binary = join(connectDir, "target", "debug", "remote-host.exe");
assert.ok(existsSync(binary), "Build the debug host first: " + binary);
assert.ok(existsSync(join(binary, "..", "remote-engine.exe")), "remote-engine.exe must sit beside " + binary);
const temp = mkdtempSync(join(tmpdir(), "remote-loopback-"));
const hostDir = join(temp, "host");
const ROUNDS = Number(process.env.REMOTE_ROUNDS) || 3;
async function freePort(port = 0) {
  const listener = createServer();
  try {
    listener.listen(port, "127.0.0.1");
    await once(listener, "listening");
    return listener.address().port;
  } catch {
    return 0;
  } finally {
    listener.close();
  }
}
const origin = "http://localhost:" + await freePort();
const debug = await freePort();
// The host pins localhost to 127.0.0.1, where the dashboard listens.
const hostOrigin = origin.replace("localhost", "127.0.0.1");
Object.assign(process.env, {
  REMOTE_ORIGIN: origin, REMOTE_TEST_DIR: hostDir, REMOTE_AUTH_FILE: join(temp, "auth.json"),
  REMOTE_HOST: "127.0.0.1", REMOTE_PORT: new URL(origin).port,
});
delete process.env.REMOTE_ENGINE;
// This scenario exercises pairing from the home screen, after the first-run walkthrough.
mkdirSync(hostDir);
writeFileSync(join(hostDir, "setup.json"), JSON.stringify({ setupComplete: true }));
writeFileSync(join(hostDir, "settings.json"), JSON.stringify({ autoEngine: false, notifyViewers: false }));
const { startServer } = await import("../server/app.ts");
const { update } = await import("../server/store.ts");
let server = await startServer();

/** Ends every connection, as a dashboard restart or network drop would, and starts again on the same port. */
async function restartServer() {
  server.emit("close");
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await delay(1500);
  server = await startServer();
}

function powershell(script, env = {}) {
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script],
    { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true }).trim();
}
/** The host's Credential Manager entry for this dashboard, or "" when there is none. */
function storedCredential() {
  return powershell(`Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Cred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct C { public int Flags; public int Type; public string Target; public string Comment; public long Written;
    public int Size; public IntPtr Blob; public int Persist; public int Count; public IntPtr Attrs; public string Alias; public string User; }
  [DllImport("advapi32", CharSet = CharSet.Unicode)] static extern bool CredReadW(string t, int type, int f, out IntPtr c);
  [DllImport("advapi32")] static extern void CredFree(IntPtr c);
  public static string Read(string t) {
    IntPtr p; if (!CredReadW(t, 1, 0, out p)) return "";
    var c = (C)Marshal.PtrToStructure(p, typeof(C)); var b = new byte[c.Size]; Marshal.Copy(c.Blob, b, 0, c.Size); CredFree(p);
    return System.Text.Encoding.UTF8.GetString(b);
  }
}
'@; [Cred]::Read($env:CRED_TARGET)`, { CRED_TARGET: "Remote host test/" + hostOrigin });
}
/** Sample during input. Checking once after launching PowerShell misses motion when a local user moves too. */
async function observePointer(move, target) {
  const watcher = spawn("powershell", ["-NoProfile", "-Command", [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
    "Write-Output 'ready'",
    "for ($i=0; $i -lt 100; $i++) { $p = [System.Windows.Forms.Cursor]::Position; Write-Output \"$($p.X) $($p.Y) $($b.Width) $($b.Height)\"; Start-Sleep -Milliseconds 10 }",
  ].join("; ")], { windowsHide: true });
  let output = "";
  watcher.stdout.on("data", buf => { output += buf; });
  const closed = once(watcher, "close");
  await Promise.race([once(watcher.stdout, "data"), closed.then(() => { throw Error("Cursor observer failed"); })]);
  await move();
  assert.equal((await closed)[0], 0);
  const samples = output.trim().split(/\r?\n/).slice(1).map(line => {
    const [x, y, w, h] = line.split(" ").map(Number);
    return { x: x / w, y: y / h, text: x + "," + y };
  });
  assert.ok(samples.length >= 90);
  return samples.find(p => Math.abs(p.x - target.x) < .01 && Math.abs(p.y - target.y) < .01) ?? samples.at(-1);
}
/** Whether the default speakers are muted. Streams must leave them alone unless a device turns muting on. */
function speakersMuted() {
  return powershell(`Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume { int f(); int g(); int h(); int i(); int j(); int k(); int l(); int m(); int n(); int o(); int p();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, Guid ctx); int GetMute(out bool mute); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
public static class Speaker {
  public static bool Muted() { var e = (IMMDeviceEnumerator)new MMDeviceEnumerator(); IMMDevice d; e.GetDefaultAudioEndpoint(0, 1, out d);
    var iid = typeof(IAudioEndpointVolume).GUID; object o; d.Activate(ref iid, 23, IntPtr.Zero, out o); bool m; ((IAudioEndpointVolume)o).GetMute(out m); return m; }
}
'@; [Speaker]::Muted()`) === "True";
}
/** Opens /api/host as the desktop would and returns the HTTP status or close code it ends with. */
function hostAttempt({ deviceId, credential }) {
  return new Promise(resolve => {
    const ws = new WebSocket(hostOrigin.replace("http", "ws") + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.on("open", () => ws.once("close", code => resolve("closed " + code)));
    ws.on("error", () => resolve("error"));
  });
}

const launchHost = () => spawn(binary, ["--minimized"], {
  windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, REMOTE_ORIGIN: "", WEBVIEW2_USER_DATA_FOLDER: join(temp, "wv"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + debug + " --remote-debugging-address=127.0.0.1" },
});
let host = launchHost(), browser, webview, app, page, member;
const button = (p, name) => p.getByRole("button", { name, exact: true }).first();
const openPairing = () => app.getByRole("main").getByRole("button", { name: "Pair", exact: true }).click();
async function attachHost() {
  app = undefined;
  for (let i = 0; i < 80; i++) {
    if (host.exitCode != null) throw Error("Host exited " + host.exitCode);
    try {
      const tabs = await (await fetch("http://127.0.0.1:" + debug + "/json/list")).json();
      if (tabs.some(t => t.type === "page" && t.url.includes("tauri.localhost"))) break;
    } catch {}
    await delay(200);
  }
  webview = await chromium.connectOverCDP("http://127.0.0.1:" + debug);
  for (let i = 0; i < 80 && !app; i++) {
    app = webview.contexts().flatMap(c => c.pages()).find(p => p.url().includes("tauri.localhost"));
    if (!app) await delay(100);
  }
  assert.ok(app, "Tauri webview not found");
  app.setDefaultTimeout(8000);
}
try {
  await attachHost();
  browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
  page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  page.on("pageerror", e => console.error(e.name, e.message.slice(0, 180)));
  page.on("response", async r => { if (r.url().endsWith("/api/dashboard") && process.env.REMOTE_DEBUG) console.log("refresh", r.status(), Date.now() % 100000, JSON.stringify((await r.json().catch(() => ({}))).devices?.map(d => d.status))); });
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.goto(origin);
  const status = await page.evaluate(async () => (await fetch("/api/auth/setup/password", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "owner", name: "Owner", password: crypto.randomUUID() })
  })).status);
  assert.equal(status, 200);
  await page.goto(origin + "/devices");

  // Add device makes one code that carries this dashboard's address and a one-time secret. The app reads it and asks
  // "Pair with <host>?" before connecting; a damaged code is refused there and nothing is sent.
  const pairFromDashboard = async () => {
    await button(page, "Add your first computer").click();
    const code = (await page.getByTestId("setup-code").innerText()).trim();
    assert.match(code, /^RMT1-[A-Za-z0-9_-]+$/);
    await openPairing();
    await app.getByLabel("Pairing code", { exact: false }).fill(code);
    await button(app, "Continue").click();
    await app.getByText(hostOrigin, { exact: true }).waitFor();
    await app.getByRole("dialog").getByRole("button", { name: "Pair", exact: true }).click();
    await app.getByRole("main").getByText("Connected", { exact: true }).waitFor();
    await page.getByRole("dialog", { name: "Add device" }).getByText("Computer added").waitFor();
    await page.keyboard.press("Escape");
    return code;
  };
  await openPairing();
  await app.getByLabel("Pairing code", { exact: false }).fill("RMT1-AAAA");
  await button(app, "Continue").click();
  await app.getByText("isn't a whole pairing code", { exact: false }).waitFor();
  await app.keyboard.press("Escape");
  const used = await pairFromDashboard();
  const paired = await page.evaluate(async () => (await (await fetch("/api/dashboard")).json()).devices[0]);
  assert.equal((await page.evaluate(async id => (await fetch("/api/devices/" + id, { method: "DELETE" })).status, paired.id)), 204);
  console.log("Paired with the code from Add device");
  await app.getByRole("main").getByText("Not paired", { exact: false }).first().waitFor();
  // A used code is refused by the dashboard, after the app asked.
  await openPairing();
  await app.getByLabel("Pairing code", { exact: false }).fill(used);
  await button(app, "Continue").click();
  await app.getByRole("dialog").getByRole("button", { name: "Pair", exact: true }).click();
  await app.getByText("wrong, used, withdrawn or expired", { exact: false }).waitFor();
  await app.keyboard.press("Escape");
  console.log("Used pairing code refused");

  for (let i = 1; i <= ROUNDS; i++) {
    await pairFromDashboard();
    await button(app, "Start").click();
    await button(app, "Stop").waitFor();
    if (process.env.REMOTE_EVIDENCE) await app.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "host.png") });
    const device = await page.evaluate(async () => (await (await fetch("/api/dashboard")).json()).devices[0]);
    const name = device.name;
    await button(page, "Choose access for " + name).waitFor();
    const credential = JSON.parse(storedCredential() || "null");
    assert.equal(credential?.deviceId, device.id, "Credential Manager holds this device's credential");
    assert.equal(credential.credential.length, 43);
    assert.equal(JSON.stringify(device).includes(credential.credential), false);
    console.log(i, "paired, credential in Credential Manager");

    const connectWith = async (viewer, mode) => {
      await button(viewer, "Choose access for " + name).click();
      await viewer.getByRole("menuitem", { name: { full: "Administrative", user: "Control", view: "View only" }[mode], exact: true }).click();
    };
    await connectWith(page, "full");
    const canvas = page.locator("canvas");
    await canvas.waitFor({ timeout: 24000 });
    await page.waitForFunction(() => document.querySelector("canvas")?.dataset.decodedSize, null, { timeout: 24000 });
    const dims = await canvas.evaluate(c => [c.width, c.height]);
    assert.ok(dims[0] >= 320 && dims[1] >= 240);
    console.log(i, "decoded", await canvas.getAttribute("data-decoded-size"));
    if (i === 1) {
      if (device.displays?.length > 1) {
        const before = await page.evaluate(async () => (await (await fetch("/api/dashboard")).json()).sessions[0].id);
        const size = await canvas.getAttribute("data-decoded-size");
        await button(page, "Select monitor").click();
        await page.getByRole("menuitem", { name: device.displays[1].label }).click();
        await page.waitForFunction(old => document.querySelector("canvas")?.dataset.decodedSize !== old, size);
        await delay(700);
        await button(page, "Select monitor").click();
        await page.getByRole("menuitem", { name: device.displays[0].label }).click();
        await page.waitForFunction(old => document.querySelector("canvas")?.dataset.decodedSize === old, size);
        assert.equal(await page.evaluate(async () => (await (await fetch("/api/dashboard")).json()).sessions[0].id), before);
        console.log("Two physical monitors decoded within one session");
      }
      await restartServer();
      await app.getByRole("main").getByText("Reconnecting", { exact: true }).waitFor().catch(() => {});
      await app.getByRole("main").getByText("Connected", { exact: true }).waitFor({ timeout: 40000 });
      await page.locator("canvas").waitFor({ timeout: 40000 });
      await page.waitForFunction(() => document.querySelector("canvas")?.dataset.decodedSize, null, { timeout: 40000 });
      console.log(i, "dashboard restarted: host and viewer reconnected on their own");
      await button(page, "Session settings").click();
      await page.getByText("Video", { exact: true }).first().waitFor();
      if (process.env.REMOTE_EVIDENCE) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "session.png"), style: "canvas { visibility: hidden !important; }" });
      }
      await page.keyboard.press("Escape");
    }
    if (i === 1) {
      const offline = () => page.waitForFunction(async () => {
        const d = await (await fetch("/api/dashboard")).json();
        return !d.sessions.length && d.devices[0]?.status === "offline";
      }, null, { timeout: 8000 });
      const connected = () => app.getByRole("main").getByText("Connected", { exact: true }).waitFor({ timeout: 16000 });
      await button(app, "Lock").click();
      await offline();
      assert.ok(existsSync(join(hostDir, "emergency-lock")));
      await page.goto(origin + "/devices/" + device.id);
      await webview.close();
      const exited = once(host, "exit");
      host.kill();
      await exited;
      await delay(800);
      host = launchHost();
      await attachHost();
      await button(app, "Unlock").waitFor();
      assert.ok(await button(app, "Start").isDisabled());
      await offline();
      await button(app, "Unlock").click();
      await button(app.getByRole("dialog"), "Unlock").click();
      await connected();
      assert.ok(!existsSync(join(hostDir, "emergency-lock")));
      await button(app, "Disconnect").click();
      await offline();
      await button(app, "Reconnect").click();
      await connected();
      await button(app, "Start").click();
      await button(app, "Stop").waitFor();
      console.log("Live lock ended the stream, survived restart, and required local unlock. Disconnect and reconnect passed.");
    } else {
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Disconnect", exact: true }).click();
      await page.waitForURL("**/devices/" + device.id);
    }

    const access = process.env.REMOTE_TEST_ACCESS || ["view", "user", "full"][(i - 1) % 3];
    const username = access;
    // Users are Control or View only; Full Access is Control with the elevated keys permission.
    const invite = await page.evaluate(async ({ access, deviceId }) => {
      const res = await fetch("/api/invitations", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "User", access: access === "view" ? "view" : "user", permissions: { elevated: access === "full" },
          deviceIds: [deviceId], allDevices: false, delivery: "copy", hours: 1 }) });
      return (await res.json()).url;
    }, { access, deviceId: device.id });
    member = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    member.setDefaultTimeout(8000);
    // Keep the stream socket so the test can send what a modified page would.
    await member.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) { if (this.url.includes("/api/stream/")) { window.__stream = this; if (typeof data === "string" && data.startsWith("move ")) window.__move = data; } return send.call(this, data); };
    });
    await member.goto(invite);
    assert.equal(new URL(member.url()).hash, "");
    await member.getByLabel(/^Name\*?$/).fill("Test " + access);
    await member.getByLabel(/^Username\*?$/).fill(username);
    await button(member, "Use a password").click();
    await member.getByLabel(/^Password\*?$/).fill("a long enough password");
    await member.getByLabel(/^Confirm password\*?$/).fill("a long enough password");
    await button(member, "Create account").click();
    await member.getByRole("heading", { name: "Waiting for approval" }).waitFor();
    await page.evaluate(async username => {
      const { users } = await (await fetch("/api/dashboard")).json();
      const grant = users.find(u => u.username === username).grants.find(g => g.pendingApproval);
      const response = await fetch("/api/invitations/" + grant.id + "/approve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username }) });
      if (!response.ok) throw new Error("Approval failed");
    }, username);
    await member.goto(origin + "/devices");
    await connectWith(member, access);
    const view = member.locator("canvas");
    await view.waitFor({ timeout: 24000 });
    await member.waitForFunction(() => document.querySelector("canvas")?.dataset.decodedSize, null, { timeout: 24000 });
    assert.equal(await button(member, "Send keys").isVisible(), access === "full");
    if (access === "full") assert.equal(speakersMuted(), false, "a Full Access stream leaves the computer's sound on");

    // Standard input: the pointer over the stream puts the real cursor on the same spot, except with View Only.
    // The target differs each round and from wherever a person left the mouse.
    // Map to the visible picture. The canvas can include letterboxing at the top or sides.
    const box = await view.evaluate(canvas => {
      const rect = canvas.getBoundingClientRect();
      const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
      const width = canvas.width * scale, height = canvas.height * scale;
      return { x: rect.x + (rect.width - width) / 2, y: rect.y + (rect.height - height) / 2, width, height };
    });
    const target = { x: 0.71 + 0.12 * Math.random(), y: 0.25 + 0.12 * Math.random() };
    const after = await observePointer(async () => {
      await member.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
      await member.mouse.move(box.x + box.width * target.x, box.y + box.height * target.y, { steps: 4 });
    }, target);
    const sent = await member.evaluate(() => window.__move);
    if (process.env.REMOTE_DEBUG) console.log({ box, target, after, size: await view.getAttribute("data-decoded-size") });
    const onTarget = Math.abs(after.x - target.x) < 0.01 && Math.abs(after.y - target.y) < 0.01;
    assert.equal(onTarget, access !== "view", `cursor at ${after.text} for target ${target.x},${target.y} with ${access}, sent ${sent}`);
    if (access === "view") assert.equal(sent, undefined);
    assert.ok(await view.isVisible());
    // Elevated input: Ctrl+Alt+Del is forwarded only for Full Access; anything else ends the stream.
    // Exercise Full Access attention only against the simulated host. Never interrupt the real desktop.
    if (access !== "full") await member.evaluate(() => window.__stream.send("attention"));
    await delay(800);
    assert.equal(await view.isVisible(), access === "full", "attention with " + access);
    console.log(i, access, "cursor", onTarget ? "followed the pointer to " + after.text : "stayed at " + after.text,
      access === "full" ? "attention skipped on physical host" : "attention ended the stream");

    if (access !== "full") {
      await member.getByText("The session ended or access is no longer available.").waitFor();
      await member.goto(origin + "/devices");
      await connectWith(member, access);
      await view.waitFor({ timeout: 24000 });
    }
    if (access === "user") {
      // Expiry: the grant runs out while the stream is open.
      update(d => { for (const g of d.grants) if (g.username === username) g.expiresAt = Date.now(); });
      await view.waitFor({ state: "detached" });
      // Their only grant is over, so their sign-in ends too.
      assert.equal(await member.evaluate(async () => (await fetch("/api/dashboard")).status), 401);
      console.log(i, access, "grant expired: stream ended live and the member was signed out");
    }
    await page.goto(origin + "/people");
    await button(page, "Delete access").click();
    await page.getByRole("dialog").getByRole("button", { name: /Delete access/ }).click();
    await view.waitFor({ state: "detached" });
    await page.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(await member.evaluate(async () => (await fetch("/api/dashboard")).status), 401);
    console.log(i, access, "signed in, accepted, decoded, revoked", access === "user" ? "after expiry" : "live");
    await member.close();

    await page.goto(origin + "/devices");
    await button(app, "Stop").click();
    await button(app, "Start").waitFor();
    if (i === 2) {
      await button(app, "Unpair").click();
      await app.getByRole("dialog").getByRole("button", { name: "Unpair", exact: true }).click();
    } else {
      await button(page, "More actions for " + name).click();
      await page.getByRole("menuitem", { name: "Computer settings" }).click();
      await button(page, "Remove computer").click();
      await page.getByRole("dialog", { name: `Remove ${name}?` }).getByRole("button", { name: "Remove computer" }).click();
    }
    await button(page, "Choose access for " + name).waitFor({ state: "detached" });
    await app.getByRole("main").getByText("Not paired", { exact: true }).waitFor();
    assert.equal(storedCredential(), "", "the host forgets a removed device's credential");
    assert.equal(await hostAttempt(credential), 401, "the old credential is refused");
    const denied = await page.evaluate(id => new Promise(resolve => {
      const ws = new WebSocket("/api/stream/" + id);
      ws.onopen = () => { ws.close(); resolve(false); };
      ws.onerror = () => resolve(true);
    }), device.id);
    assert.equal(denied, true);
    console.log(i, "removed, credential deleted, host and viewer reconnects refused");
  }
} catch (error) {
  if (page) console.error("Dashboard stopped at", new URL(page.url()).pathname,
    JSON.stringify(await page.evaluate(async () => (await (await fetch("/api/dashboard")).json()).devices?.map(d => [d.id, d.status])).catch(e => e.message)));
  if (process.env.REMOTE_EVIDENCE) {
    await page?.screenshot({ style: "canvas { visibility: hidden !important; }", path: join(process.env.REMOTE_EVIDENCE, "failure-dashboard.png") }).catch(() => {});
    await app?.screenshot({ style: "canvas { visibility: hidden !important; }", path: join(process.env.REMOTE_EVIDENCE, "failure-app.png") }).catch(() => {});
    if (member && !member.isClosed()) {
      console.error("Member stopped at", new URL(member.url()).pathname);
      await member.screenshot({ style: "canvas { visibility: hidden !important; }", path: join(process.env.REMOTE_EVIDENCE, "failure-member.png") }).catch(() => {});
    }
  }
  throw error;
} finally {
  await browser?.close();
  await webview?.close();
  host.kill();
  for (let i = 0; i < 50 && host.exitCode == null; i++) await delay(100);
  server.close();
  // Never leave the host's test credential behind, even when a round failed. Only this run's own entry is deleted.
  try { execFileSync("cmdkey", [`/delete:"Remote host test/${hostOrigin}"`], { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true }); } catch { /* not found */ }
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
