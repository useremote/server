// Build the dashboard first. The browser and simulated hosts never launch Remote Connect.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";

const temp = mkdtempSync(join(tmpdir(), "remote-devices-ui-"));
const origin = "http://localhost:52839";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(temp, "auth.json") });
const { createApp } = await import("../server/app.ts");
const { redeem } = await import("../server/pair-for-tests.ts");
const { createSession, load, update } = await import("../server/store.ts");
update(d => { d.owner = { id: "journal", name: "Jordan", username: "jordan" }; });
const token = createSession(load().revision);
const server = createApp().listen(52839, "127.0.0.1");
const receive = socket => once(socket, "message", { signal: AbortSignal.timeout(5000) })
  .then(([bytes]) => JSON.parse(bytes.toString()));
let browser, host, enroll;

try {
  await once(server, "listening");
  browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390, reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/test-cookie", route => route.fulfill({ body: "", headers: {
      "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    } }));
    await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
    const capture = async name => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (process.env.REMOTE_EVIDENCE) await page.screenshot({
        path: join(process.env.REMOTE_EVIDENCE, `${name}-${width}.png`), animations: "disabled",
      });
    };
    // Never hand a remote-host: link to the system: the test notes the click and stops there.
    await page.addInitScript(() => addEventListener("click", event => {
      const link = event.target instanceof Element && event.target.closest("a[href^='remote-host:']");
      if (link) { event.preventDefault(); window.remoteHostLink = link.getAttribute("href"); }
    }, true));
    await page.goto(origin + "/test-cookie");
    await page.goto(origin + "/devices");
    const add = page.getByRole("button", { name: "Add device" });
    await add.waitFor();
    assert.equal(await page.getByRole("button", { name: "Add device", exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "Help someone" }).count(), 0, "temporary support is gone");
    await capture("first-computer");

    await page.route("**/api/devices/codes", route => route.fulfill({
      status: 503, json: { error: "Couldn't get a code." },
    }), { times: 1 });
    await add.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add device" });
    const pairHere = dialog.getByRole("link", { name: "Pair this computer" });
    const activate = async label => {
      const tab = dialog.getByRole("tab", { name: label });
      await tab.focus();
      await page.keyboard.press("Enter");
    };
    await dialog.getByRole("alert").getByText("Couldn't get a code.").waitFor();
    await capture("code-failure");
    await dialog.getByRole("button", { name: "Get a new code" }).click();
    await pairHere.waitFor();
    assert.equal(await dialog.getByTestId("setup-expires").count(), 0, "no code on this tab, so no countdown");
    assert.equal(await dialog.getByRole("button", { name: "Get a new code" }).count(), 0);
    const link = await pairHere.getAttribute("href");
    assert.match(link, /^remote-host:\/\/pair\?k=.+$/);
    await pairHere.click();
    assert.equal(await page.evaluate(() => window.remoteHostLink), link);
    await dialog.getByTestId("setup-fallback").getByText(/If Remote Connect didn't open/).waitFor();
    await capture("remote-host-did-not-open");
    await activate("Another computer");
    await dialog.getByText(/Let devices on my home network connect directly/).waitFor();
    assert.equal(await dialog.getByTestId("setup-code").count(), 0);
    assert.equal(await dialog.getByTestId("setup-expires").count(), 0);
    const tabs = await dialog.getByRole("tab").all();
    const [first, secondTab] = await Promise.all(tabs.map(tab => tab.boundingBox()));
    assert.ok(first && secondTab && Math.abs(first.width - secondTab.width) <= 1);
    await capture("pairing-local-address-warning");
    await activate("This computer");
    await pairHere.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.id === "add-computer");
    await page.keyboard.press("Enter");
    await pairHere.waitFor();
    // Issue a second code outside the dialog so its first code is no longer valid.
    const second = await page.evaluate(() => fetch("/api/devices/codes", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(r => r.json()));
    assert.ok(second.id, JSON.stringify(second));
    await dialog.getByText("Code expired or replaced", { exact: true }).waitFor();
    await dialog.getByRole("link", { name: "Troubleshoot" }).waitFor();
    await capture("code-expired");
    const renewal = page.waitForResponse(r => r.url().endsWith("/api/devices/codes") && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Get a new code" }).click();
    const issued = await (await renewal).json();
    await pairHere.waitFor();
    assert.notEqual(issued.id, second.id);
    await page.evaluate(id => fetch("/api/devices/codes/" + id, { method: "DELETE" }), second.id);
    await capture("waiting-for-host");

    const name = "Office workstation";
    const paired = await redeem(origin.replace("http:", "ws:"), issued.code, { name });
    await dialog.getByText("Device added", { exact: true }).waitFor();
    await capture("computer-added");
    host = new WebSocket(origin.replace("http:", "ws:") + "/api/host", { headers: {
      "x-remote-device": paired.deviceId, authorization: "Bearer " + paired.credential,
    } });
    assert.equal((await receive(host)).op, "paired");
    host.send(JSON.stringify({ op: "health", enabled: true, uptime: 1, monitors: [], level: "control", localAllow: { input: true, elevated: false } }));
    await dialog.getByRole("button", { name: "Connect", exact: true }).waitFor();
    await capture("computer-online");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    const choose = page.getByRole("button", { name: "Other ways to connect to " + name });
    if (width === 390) await choose.tap();
    else {
      await choose.focus();
      await page.keyboard.press("ArrowDown");
    }
    await page.getByRole("menuitem", { name: "View only" }).waitFor();
    assert.equal(await page.getByRole("menuitem", { name: /Administrative/ }).count(), 0, "the host has no Administrative input");
    await capture("host-mode-menu");
    await page.keyboard.press("Escape");

    await page.goto(origin + "/devices/" + paired.deviceId);
    const breadcrumbs = page.getByRole("navigation", { name: /breadcrumb/i });
    await breadcrumbs.getByRole("link", { name: "Devices" }).waitFor();
    await capture("computer-overview");
    await breadcrumbs.getByRole("link", { name: "Devices" }).click();
    await page.waitForURL(origin + "/devices");
    await page.goto(origin + "/devices/" + paired.deviceId + "/settings");
    await breadcrumbs.getByRole("link", { name }).waitFor();
    await page.getByRole("tab", { name: "Settings" }).waitFor();
    const requireApproval = page.getByRole("switch", { name: "Approve each connection" });
    await requireApproval.press("Space");
    await page.getByRole("button", { name: "Save changes" }).waitFor();
    const heartbeat = page.waitForResponse(async response => response.url().endsWith("/api/dashboard") && response.ok() &&
      (await response.json()).devices.some(device => device.id === paired.deviceId && device.health?.uptime === 42));
    host.send(JSON.stringify({ op: "health", enabled: true, uptime: 42, monitors: [], level: "control", localAllow: { input: true, elevated: false } }));
    await heartbeat;
    assert.equal(await requireApproval.getAttribute("aria-checked"), "true", "host heartbeats preserve unsaved policy changes");
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Edit device" });
    await editor.getByRole("textbox", { name: /Name/ }).fill("Office computer");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("heading", { name: "Office computer" }).waitFor();
    await capture("computer-settings");
    const otherId = "b".repeat(32);
    update(d => {
      d.devices.push({ id: otherId, type: "desktop", name: "Other computer", ownerId: "journal", settings: {} });
      d.members ??= [];
      if (!d.members.some(member => member.id === "member"))
        d.members.push({ id: "member", username: "member", name: "Test Member", createdAt: new Date().toISOString() });
      d.grants.push({ id: "existing", deviceId: otherId, userId: "member", access: "view", accepted: true, expiresAt: null, inviteUntil: 0 });
    });
    await page.goto(origin + "/devices/" + paired.deviceId);
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const share = page.getByRole("dialog", { name: "Share Office computer" });
    await share.getByRole("combobox", { name: "Person" }).click();
    await page.getByRole("option", { name: "Test Member" }).click();
    await share.getByRole("combobox", { name: "Access" }).click();
    await page.getByRole("option", { name: "View only" }).click();
    await share.getByRole("button", { name: "Share", exact: true }).click();
    await share.waitFor({ state: "hidden" });
    const granted = load().grants.filter(grant => grant.userId === "member");
    assert.deepEqual(new Set(granted.map(grant => grant.deviceId)), new Set([otherId, paired.deviceId]));
    assert.ok(granted.every(grant => grant.access === "view"));
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await share.getByRole("button", { name: "Invite someone" }).click();
    const invite = page.getByRole("dialog", { name: "Invite someone" });
    await invite.getByRole("button", { name: /Devices.*Office computer/ }).waitFor();
    await capture("share-invitation");
    await page.keyboard.press("Escape");
    const disconnected = once(host, "close");
    host.terminate();
    await disconnected;
    await page.goto(origin + "/connect/" + paired.deviceId + "?access=view");
    await page.getByRole("heading", { name: "Couldn't connect to Office computer" }).waitFor();
    await page.getByText("Turn this device on and start Remote Connect on it.").waitFor();
    assert.equal(await page.getByRole("link", { name: "Troubleshoot" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Try again" }).count(), 0);
    await capture("connect-offline");
    await page.goto(origin + "/devices");
    const off = page.getByRole("button", { name: /^Connect to Office computer/ });
    assert.equal(await off.getAttribute("aria-disabled"), "true", "a device that is off keeps a dimmed Connect that says what to do");
    await off.hover();
    await page.getByRole("tooltip").getByText("Turn this device on and start Remote Connect on it.").or(page.getByText("Turn this device on and start Remote Connect on it.")).first().waitFor();
    await capture("devices-offline");
    await page.goto(origin + "/devices/" + paired.deviceId + "/settings");
    await page.getByRole("button", { name: "Remove device" }).click();
    const remove = page.getByRole("dialog", { name: "Remove Office computer?" });
    await remove.getByRole("button", { name: "Remove device" }).click();
    await page.waitForURL(origin + "/devices");
    const removedOther = await page.evaluate(id => fetch("/api/devices/" + id, { method: "DELETE" }).then(r => r.status), otherId);
    assert.equal(removedOther, 204);
    await page.reload();
    await page.getByRole("button", { name: "Add device" }).waitFor();
    assert.deepEqual(errors, []);
    host.terminate();
    await page.context().close();
  }
  // Exercise copying from a remote dashboard address. The requests still go to the local fixture.
  const remoteAddress = "https://dashboard.example.test";
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: remoteAddress });
  await page.route(remoteAddress + "/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/update") return route.fulfill({ json: { current: "0.1.0", releases: [] } });
    if (url.pathname === "/api/notifications/stream") return route.fulfill({ status: 204 });
    const response = await route.fetch({ url: origin + url.pathname + url.search,
      headers: { ...route.request().headers(), origin, cookie: `__Host-remote_session=${token}` } });
    return route.fulfill({ response });
  });
  await page.goto(remoteAddress + "/devices");
  await page.getByRole("button", { name: "Another computer", exact: true }).tap();
  const dialog = page.getByRole("dialog", { name: "Add device" });
  const code = await dialog.getByTestId("setup-code").innerText();
  assert.match(code, /^RMT1-[A-Za-z0-9_-]+$/);
  await dialog.getByTestId("setup-expires").waitFor();
  assert.equal(await dialog.getByRole("textbox").count(), 0);
  await dialog.getByRole("button", { name: "Copy pairing code" }).tap();
  await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, code);
  await dialog.getByRole("button", { name: "Close dialog", exact: true }).tap();
  await dialog.waitFor({ state: "hidden" });
  await page.context().close();
  console.log("Headless device onboarding, pairing progress, access limits, settings and sharing passed");
} finally {
  await browser?.close();
  host?.terminate();
  enroll?.terminate();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
