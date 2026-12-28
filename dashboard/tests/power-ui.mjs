// Build the dashboard first. It uses a loopback mock host. The host window's power settings are tested natively
// (Remote Connect's view).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";

const temp = mkdtempSync(join(tmpdir(), "remote-power-ui-"));
const port = Number(process.env.REMOTE_TEST_POWER_UI_PORT ?? 52821);
const origin = `http://localhost:${port}`;
process.env.REMOTE_ORIGIN = origin;
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
const { createApp } = await import("../server/app.ts");
const { createSession, hashToken, load, memberSession, update } = await import("../server/store.ts");
const id = "b".repeat(32);
const name = "Lab desktop";
const credential = randomBytes(32).toString("base64url");
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id, name, ownerId: "owner", type: "desktop", credentialHash: hashToken(credential), settings: {} });
  d.members = [{ id: "member", username: "member", name: "Member", createdAt: new Date().toISOString() }];
  d.grants.push({ id: "member", deviceId: id, userId: "member", access: "full", accepted: true, expiresAt: null, inviteUntil: 0 });
});
const ownerToken = createSession(load().revision);
const memberToken = memberSession("member");
const server = createApp().listen(port, "127.0.0.1");
const requests = [];
let browser, host;

async function pageFor(width, token) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width < 640, reducedMotion: "reduce" });
  page.setDefaultTimeout(6500);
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
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, name + ".png"), animations: "disabled" });
}

async function dashboard() {
  const page = await pageFor(1280, ownerToken);
  await page.goto(origin + "/devices");
  const more = page.getByRole("button", { name: `More actions for ${name}` });
  const restart = page.getByRole("menuitem", { name: "Restart", exact: true });
  const wake = page.getByRole("menuitem", { name: "Wake", exact: true });
  const dialog = page.getByRole("alertdialog", { name: `Restart ${name}?` });
  const confirm = dialog.getByRole("button", { name: "Restart", exact: true });
  await more.focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => [...document.querySelectorAll('[role="menuitem"]')].some(el => el.textContent === "Restart" && el.getAttribute("aria-disabled") !== "true"));
  assert.equal(await wake.isDisabled(), true);
  assert.equal(await wake.innerText(), "Wake");
  assert.equal(await wake.getAttribute("aria-describedby"), null);
  const sleep = page.getByRole("menuitem", { name: "Sleep", exact: true });
  assert.equal(await sleep.innerText(), "Sleep");
  assert.equal(await sleep.isDisabled(), true);
  const hint = page.getByText("Turned off or blocked in Remote Connect on this device.", { exact: true });
  for (let step = 0; step < 8 && !(await sleep.evaluate(el => el === document.activeElement)); step++) await page.keyboard.press("ArrowDown");
  assert.ok(await sleep.evaluate(el => el === document.activeElement), "Arrow keys reach disabled Sleep");
  await hint.waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await page.getByRole("alertdialog").count(), 0);
  assert.equal(requests.length, 0);
  await page.keyboard.press("ArrowUp");
  await hint.waitFor({ state: "hidden" });
  await sleep.hover();
  await hint.waitFor();
  await capture(page, "dashboard-power-hint");
  await restart.hover();
  await hint.waitFor({ state: "hidden" });
  await capture(page, "dashboard-power-menu");
  for (let step = 0; step < 5 && !(await restart.evaluate(el => el === document.activeElement)); step++) await page.keyboard.press("ArrowDown");
  assert.ok(await restart.evaluate(el => el === document.activeElement), "Arrow keys reach the enabled action");
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  assert.equal(requests.length, 0, "opening confirmation never sends a power command");
  await capture(page, "dashboard-power-dialog");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(requests.length, 0);
  assert.ok(await more.evaluate(el => el === document.activeElement), "Escape restores focus to the More actions button");
  await more.click();
  await restart.click();
  await confirm.click();
  await page.getByText(`${name} is restarting`, { exact: true }).waitFor();
  assert.deepEqual(requests.map(request => request.action), ["restart"]);
  await page.close();

  const mobile = await pageFor(390, ownerToken);
  await mobile.goto(`${origin}/devices/${id}`);
  await mobile.getByRole("button", { name: `More actions for ${name}` }).tap();
  assert.equal(await mobile.getByRole("menuitem", { name: "Wake", exact: true }).isDisabled(), true);
  const off = mobile.getByRole("menuitem", { name: "Sleep", exact: true });
  const rect = await off.boundingBox();
  assert.ok(rect.height >= 40);
  await mobile.touchscreen.tap(rect.x + 12, rect.y + rect.height / 2);
  assert.equal(await mobile.getByRole("alertdialog").count(), 0);
  assert.equal(requests.length, 1);
  await mobile.getByRole("menuitem", { name: "Restart", exact: true }).tap();
  const mobileDialog = mobile.getByRole("alertdialog", { name: `Restart ${name}?` });
  await mobileDialog.waitFor();
  await capture(mobile, "dashboard-power-mobile");
  await mobileDialog.getByRole("button", { name: "Cancel" }).tap();
  await mobileDialog.waitFor({ state: "hidden" });
  assert.equal(requests.length, 1);
  await mobile.close();

  const member = await pageFor(1280, memberToken);
  await member.goto(origin + "/devices");
  await member.getByText(name, { exact: true }).waitFor();
  assert.equal(await member.getByRole("button", { name: `More actions for ${name}` }).count(), 0);
  await member.close();
}

try {
  await once(server, "listening");
  host = new WebSocket(origin.replace("http:", "ws:") + "/api/host", {
    headers: { authorization: `Bearer ${credential}`, "x-remote-device": id },
  });
  host.on("message", data => {
    const message = JSON.parse(data);
    if (message.op !== "power") return;
    requests.push(message);
    host.send(JSON.stringify({ op: "power-result", id: message.id, result: "accepted" }));
  });
  await once(host, "message", { signal: AbortSignal.timeout(5000) });
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], power: ["restart"] }));
  browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
  await dashboard();
  console.log("Power UI verified with a mock host.");
} finally {
  await browser?.close();
  host?.terminate();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
