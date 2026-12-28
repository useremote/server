// Build the dashboard first. It uses the real server and a loopback mock host that echoes input; nothing runs a
// shell. The host window's terminal controls are tested natively (Remote Connect's view). REMOTE_EVIDENCE=<dir> saves
// screenshots.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";

const temp = mkdtempSync(join(tmpdir(), "remote-terminal-ui-"));
const port = Number(process.env.REMOTE_TEST_TERMINAL_UI_PORT ?? 52823);
const origin = `http://localhost:${port}`;
process.env.REMOTE_ORIGIN = origin;
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
const { createApp } = await import("../server/app.ts");
const { createSession, hashToken, load, memberSession, update } = await import("../server/store.ts");
const { hashPassword } = await import("../server/password.ts");
const { codeAt, newSecret } = await import("../server/totp.ts");
const password = "test terminal password";
const hash = await hashPassword(password);
const secret = newSecret();
const id = "c".repeat(32);
const name = "Lab desktop";
const credential = randomBytes(32).toString("base64url");
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.password = { hash, changedAt: new Date().toISOString() };
  d.totp = { secret, enabledAt: new Date().toISOString(), lastStep: -1 };
  d.devices.push({ id, name, ownerId: "owner", type: "desktop", credentialHash: hashToken(credential), settings: {} });
  d.members = [{ id: "member", username: "member", name: "Member", createdAt: new Date().toISOString() }];
  d.grants.push({ id: "member", deviceId: id, userId: "member", access: "full", accepted: true, expiresAt: null, inviteUntil: 0 });
});
const ownerToken = createSession(load().revision);
const memberToken = memberSession("member");
const server = createApp().listen(port, "127.0.0.1");
/** What the mock host received, in order. */
const received = [];
/** While set, the mock host doesn't confirm opens: they wait in `held`. */
let hold = false;
const held = [];
let browser, host;

async function until(check, what) {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) throw Error(`Timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

async function pageFor(width, token) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce", hasTouch: width < 400 });
  page.setDefaultTimeout(6500);
  page.violations = [];
  page.on("console", m => /Content Security Policy|Refused to/.test(m.text()) && page.violations.push(m.text()));
  page.on("pageerror", e => console.error("Page error:", e.message));
  if (token) {
    await page.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
      "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    } }));
    await page.goto(`${origin}/test-cookie`);
  }
  await page.route("**/api/update**", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  return page;
}

async function capture(page, name) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scrolling");
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, name + ".png"), animations: "disabled" });
}

const output = (tid, text) => host.send(JSON.stringify({ op: "terminal-output", id: tid, data: Buffer.from(text).toString("base64") }));
const inputs = () => received.filter(m => m.op === "terminal-input").map(m => m.data).join("");

async function dashboard() {
  const page = await pageFor(1280, ownerToken);
  await page.goto(`${origin}/devices`);
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Terminal" }).click();
  await page.waitForURL(`${origin}/devices/${id}/terminal`);
  const open = page.getByRole("button", { name: "Open terminal" });
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some(b => b.textContent === "Open terminal" && !b.disabled));
  assert.equal(await page.locator("#terminal-help").count(), 0, "key help waits for a terminal");
  await capture(page, "dashboard-terminal-ready");
  update(d => { d.sessions[hashToken(ownerToken)].verifiedAt = Date.now() - 301_000; });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Confirm it's you" });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole("button", { name: /passkey|Single sign-on/ }).count(), 0);
  await capture(page, "dashboard-terminal-confirm");
  await dialog.getByLabel("Password").fill("wrong password");
  await dialog.getByLabel("Six-digit code").fill("000000");
  await page.keyboard.press("Enter");
  await dialog.getByRole("alert").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(received.length, 0, "the host sees nothing on failure or cancellation");
  await open.click();
  assert.equal(await dialog.getByLabel("Password").inputValue(), "");
  await dialog.getByLabel("Password").fill(password);
  await dialog.getByLabel("Six-digit code").fill(codeAt(secret, Math.floor(Date.now() / 30_000)));
  await dialog.getByRole("button", { name: "Confirm" }).click();
  const log = page.getByRole("log", { name: `Terminal on ${name}` });
  await log.getByText("PS C:\\Users\\owner>").waitFor();
  const opened = received.find(m => m.op === "terminal-open");
  assert.equal(opened.owner, "Owner");
  assert.ok(opened.cols >= 20 && opened.rows >= 5, "the page asks for a size that fits");
  // Typing goes to the host, keys become what a console expects, and colours render without inline style rules.
  await page.keyboard.type("dir");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Control+c");
  await page.waitForFunction(() => true);
  await expectInputs("dir\r\u001b[A\u0003");
  // Tab completes in the shell and keeps focus; the documented key moves focus out without sending anything.
  const terminalFocused = () => page.evaluate(label => document.activeElement?.getAttribute("aria-label") === label, `Terminal input for ${name}`);
  await page.keyboard.press("Tab");
  await expectInputs("dir\r\u001b[A\u0003\t");
  assert.equal(await terminalFocused(), true, "Tab stays in the terminal");
  // Each shortcut is its own item, one non-interactive chip per key.
  const help = page.locator("#terminal-help li");
  assert.equal(await help.count(), 3);
  assert.deepEqual(await help.first().locator("kbd").allTextContents(), ["Ctrl", "C"]);
  assert.deepEqual(await help.nth(2).locator("kbd").allTextContents(), ["Ctrl", "Shift", "F6"]);
  assert.equal(await help.first().locator("button, a, [tabindex]").count(), 0, "chips are not interactive");
  await help.nth(2).getByText("Leave the terminal").waitFor();
  await page.keyboard.press("Control+Shift+F6");
  assert.equal(await terminalFocused(), false, "Ctrl+Shift+F6 leaves the terminal");
  await log.click();
  assert.equal(await terminalFocused(), true, "clicking the terminal goes back to it");
  await expectInputs("dir\r\u001b[A\u0003\t");
  await log.getByText("green").waitFor();
  // ANSI colours follow Kumo's theme: the dark green, then the darker light-mode green.
  const colour = () => log.getByText("green").evaluate(el => getComputedStyle(el).color);
  await page.evaluate(() => { document.documentElement.dataset.mode = "dark"; });
  assert.equal(await colour(), "rgb(74, 222, 128)");
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector("[role=log]").parentElement).backgroundColor !== "rgb(13, 17, 23)"), true, "the panel uses Kumo's surface, not a fixed colour");
  assert.match(await page.evaluate(() => getComputedStyle(document.querySelector("[role=log]")).fontFamily), /ui-monospace/);
  await page.evaluate(() => { document.documentElement.dataset.mode = "light"; });
  assert.equal(await colour(), "rgb(21, 128, 61)");
  await capture(page, "dashboard-terminal-light");
  await page.evaluate(() => { document.documentElement.dataset.mode = "dark"; });
  await page.getByRole("button", { name: "End terminal" }).waitFor();
  await capture(page, "dashboard-terminal-open");

  // The Devices page lists it with an End button, and ending it there closes the page's terminal.
  const sessions = await pageFor(1280, ownerToken);
  await sessions.goto(`${origin}/devices`);
  await sessions.getByText("Owner has a terminal open").waitFor();
  await capture(sessions, "dashboard-sessions-terminal");
  const endOnSessions = sessions.getByRole("button", { name: `End the terminal on ${name}` });
  const deleteRoute = async route => {
    if (route.request().method() !== "DELETE") return route.fallback();
    await route.fulfill({ status: 503, json: { error: "Try again." } });
  };
  await sessions.route("**/api/terminals/*", deleteRoute);
  await endOnSessions.click();
  await sessions.getByText("Couldn't end the terminal", { exact: true }).waitFor();
  assert.equal(await endOnSessions.isVisible(), true, "a failed end leaves the active terminal available for retry");
  await sessions.unroute("**/api/terminals/*", deleteRoute);
  await endOnSessions.click();
  await sessions.getByText(`Terminal on ${name} ended`).waitFor();
  await page.getByText("It was ended from the Devices page.").waitFor();
  assert.ok(received.some(m => m.op === "terminal-close" && m.reason === "owner"));
  await sessions.close();

  // Open again, then the page's own End button.
  received.length = 0;
  await open.click();
  await log.getByText("PS C:\\Users\\owner>").waitFor();
  await page.getByRole("button", { name: "End terminal" }).click();
  await page.getByText("You ended it.").waitFor();
  await capture(page, "dashboard-terminal-ended");

  // Ending while the ticket is still on its way: the late ticket opens nothing.
  received.length = 0;
  let release;
  const ticketRoute = `${origin}/api/devices/${id}/terminal`;
  await page.route(ticketRoute, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise(r => (release = r));
    await route.continue();
  });
  await open.click();
  await until(() => release, "the ticket request");
  await page.getByRole("button", { name: "End terminal" }).click();
  await page.getByText("You ended it before it opened.").waitFor();
  release();
  await page.waitForTimeout(500);
  assert.equal(received.filter(m => m.op === "terminal-open").length, 0, "nothing reaches the computer");
  await page.unroute(ticketRoute);
  await page.getByRole("button", { name: "Open terminal" }).waitFor();

  // A size change while the computer starts the shell reaches it once it confirms.
  hold = true;
  await open.click();
  await until(() => held.length === 1, "the open request");
  await page.getByRole("status").filter({ hasText: "Opening a terminal" }).waitFor();
  const asked = held[0];
  await page.setViewportSize({ width: 900, height: 640 });
  await page.waitForTimeout(400);
  assert.equal(received.filter(m => m.op === "terminal-resize").length, 0, "nothing is resized before the computer confirms");
  host.send(JSON.stringify({ op: "terminal-opened", id: asked.id }));
  await until(() => received.some(m => m.op === "terminal-resize"), "the resize on confirmation");
  const resized = received.find(m => m.op === "terminal-resize");
  assert.equal(resized.id, asked.id);
  assert.ok(resized.cols < asked.cols && resized.rows < asked.rows, "the size that fits now");
  await page.getByRole("button", { name: "End terminal" }).click();
  await page.getByText("You ended it.").waitFor();

  // Ending while the computer is still starting the shell.
  await page.getByRole("button", { name: "Open terminal" }).click();
  await until(() => held.length === 2, "the second open request");
  await page.getByRole("button", { name: "End terminal" }).click();
  await page.getByText("You ended it.").waitFor();
  await until(() => received.some(m => m.op === "terminal-close" && m.id === held[1].id && m.reason === "owner"), "the computer told");
  hold = false;
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.deepEqual(page.violations, [], "the page runs under the dashboard's content security policy");
  await page.close();

  // A narrow window still fits.
  const mobile = await pageFor(390, ownerToken);
  await mobile.goto(`${origin}/devices/${id}/terminal`);
  await mobile.getByRole("button", { name: "Open terminal" }).waitFor();
  await capture(mobile, "dashboard-terminal-mobile");
  const cdp = await mobile.context().newCDPSession(mobile);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
  } });
  assert.equal(await mobile.evaluate(async () => {
    const post = (step, body) => fetch("/api/passkeys/" + step, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const options = await (await post("options", { kind: "passkey" })).json();
    const response = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
    return (await post("verify", { response: response.toJSON(), passkeyName: "Virtual" })).status;
  }), 200);
  update(d => {
    delete d.sessions[hashToken(ownerToken)].verifiedAt;
    d.totp = null;
    d.password = null;
  });
  await mobile.getByRole("button", { name: "Open terminal" }).tap();
  const confirm = mobile.getByRole("dialog", { name: "Confirm it's you" });
  await confirm.getByRole("button", { name: "Continue with passkey" }).waitFor();
  assert.equal(await confirm.getByRole("button", { name: "Single sign-on" }).count(), 0);
  assert.equal(await confirm.getByLabel("Password").count(), 0);
  await capture(mobile, "dashboard-terminal-confirm-mobile");
  await confirm.getByRole("button", { name: "Cancel" }).tap();
  await confirm.waitFor({ state: "hidden" });
  await mobile.getByRole("button", { name: "Open terminal" }).tap();
  await confirm.getByRole("button", { name: "Continue with passkey" }).tap();
  await mobile.getByRole("log", { name: `Terminal on ${name}` }).getByText("PS C:\\Users\\owner>").waitFor();
  assert.ok(load().passkeys[0].lastUsedAt);
  await mobile.getByRole("button", { name: "End terminal" }).tap();
  await mobile.getByText("You ended it.").waitFor();
  assert.deepEqual(mobile.violations, []);
  await mobile.close();

  // A User without the terminal permission never sees it: the page says so and the menu isn't offered.
  const member = await pageFor(1280, memberToken);
  await member.goto(`${origin}/devices/${id}/terminal`);
  await member.getByText("Your account doesn't include the terminal").waitFor();
  assert.equal(await member.getByRole("button", { name: "Open terminal" }).count(), 0);
  await member.close();
}

async function expectInputs(expected) {
  const until = Date.now() + 3000;
  while (inputs() !== expected && Date.now() < until) await new Promise(r => setTimeout(r, 50));
  assert.equal(inputs(), expected);
}

try {
  await once(server, "listening");
  host = new WebSocket(origin.replace("http:", "ws:") + "/api/host", {
    headers: { authorization: `Bearer ${credential}`, "x-remote-device": id },
  });
  host.on("message", data => {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m.op?.startsWith("terminal-")) return;
    received.push(m);
    if (m.op === "terminal-open" && hold) held.push(m);
    else if (m.op === "terminal-open") {
      host.send(JSON.stringify({ op: "terminal-opened", id: m.id }));
      output(m.id, "Windows PowerShell\r\n\r\nPS C:\\Users\\owner> ");
    }
    if (m.op === "terminal-input" && m.data === "\r") output(m.id, "\r\n\u001b[32mgreen\u001b[0m\r\nPS C:\\Users\\owner> ");
  });
  await once(host, "message", { signal: AbortSignal.timeout(5000) });
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], terminal: true }));
  browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
  await dashboard();
  console.log("Terminal UI verified with a mock host.");
} finally {
  await browser?.close();
  host?.terminate();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
