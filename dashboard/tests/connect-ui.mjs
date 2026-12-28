// Build the dashboard first. Uses a local test account and a simulated host.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PowerIcon } from "@phosphor-icons/react";

// The Connect button uses the same power icon as Disconnect.
const powerPath = /<path d="([^"]+)"/.exec(renderToStaticMarkup(createElement(PowerIcon)))[1];

const temp = mkdtempSync(join(tmpdir(), "remote-connect-ui-"));
const origin = "http://localhost:52817";
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = origin;
// A denied person waits before asking again; short here so the retry below is allowed.
process.env.REMOTE_TEST = "1";
// Administrative sessions here need no permission helper on the simulated computer.
process.env.REMOTE_TEST_ADMIN_INPUT = "1";
process.env.REMOTE_TEST_DENIAL_MS = "300";
const { createApp } = await import("../server/app.ts");
const { createSession, hashToken, load, memberSession, update } = await import("../server/store.ts");
const id = "a".repeat(32);
const name = "Lab desktop";
const credential = randomBytes(32).toString("base64url");
const modes = { full: "Administrative", user: "Control", view: "View only" };
const members = Object.keys(modes);
const username = access => access;
const expiry = Date.now() + 600_000;
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id, name, ownerId: "owner", type: "desktop", credentialHash: hashToken(credential), settings: {} });
  d.server.video_enhancement = "off";
  for (const access of members) {
    // A User's stored Admin Control grant with elevated keys is from before they needed an Admin account: it is held to Control.
    (d.members ??= []).push({ id: username(access), username: username(access), name: access === "full" ? "Test Member" : access + " member", createdAt: new Date().toISOString(), ...(access === "user" ? { expiresAt: expiry } : {}) });
    d.grants.push({ id: access, deviceId: id, userId: username(access), access, accepted: true,
      expiresAt: access === "user" ? expiry : null, inviteUntil: 0, ...(access === "full" ? { permissions: { elevated: true } } : {}) });
  }
  // An Admin has Administrative access on this explicitly shared device.
  d.members.push({ id: "admin", username: "admin", name: "Admin member", role: "Admin", createdAt: new Date().toISOString() });
  d.grants.push({ id: "admin", deviceId: id, userId: "admin", access: "full", accepted: true, expiresAt: null, inviteUntil: 0, role: "Admin" });
});
const ownerToken = createSession(load().revision);
const server = createApp().listen(52817, "127.0.0.1");
const starts = [];
const inputs = [];
let browser, host, secondHost;

async function connectHost(deviceId = id) {
  const socket = new WebSocket(origin.replace("http:", "ws:") + "/api/host", {
    headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId },
  });
  socket.on("message", (data, binary) => {
    if (binary) return;
    const message = JSON.parse(data);
    if (message.op === "input") inputs.push(message.line);
    if (message.op === "start") {
      starts.push(message);
      socket.send(Buffer.concat([Buffer.from(message.id, "hex"), Buffer.from([1, 0])]));
    }
  });
  await once(socket, "message", { signal: AbortSignal.timeout(5000) });
  // Hosts report health as soon as they are accepted; viewers are refused until then.
  socket.send(JSON.stringify({ op: "health", enabled: true, adminInput: true, uptime: 1, monitors: [] }));
  return socket;
}

async function openPage(token, width) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width < 640, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  const signIn = origin + "/test-cookie";
  await page.route(signIn, route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await page.goto(signIn);
  await page.unroute(signIn);
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.addInitScript(() => {
    window.AudioDecoder = undefined;
    window.VideoDecoder = class {
      state = "unconfigured";
      decodeQueueSize = 0;
      static async isConfigSupported(config) { return { supported: true, config }; }
      constructor({ output }) { this.output = output; }
      configure() { this.state = "configured"; }
      decode() { this.output(new VideoFrame(new OffscreenCanvas(640, 360).getContext("2d").canvas, { timestamp: 0 })); }
      close() { this.state = "closed"; }
    };
  });
  return page;
}

const chooseAccess = page => page.getByRole("button", { name: `Other ways to connect to ${name}` });
const modeItem = (page, access) => page.getByRole("menuitem", { name: modes[access], exact: true });
const viewer = page => page.getByRole("application", { name: `Remote screen of ${name}` });
const disconnect = async page => {
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
};
// The viewer no longer names its access level. The start request, checked after each wait, carries it.
const activeMode = page => viewer(page).locator("canvas");
async function capture(page, file) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, file + ".png"), animations: "disabled" });
}
async function checkExpiryTooltip(page, timer, keyboard = false) {
  const expected = await page.evaluate(expiry => {
    const end = new Date(expiry);
    const day = end.toDateString() === new Date().toDateString() ? "today" : "tomorrow";
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(end);
    return `Expires ${day} at ${time}`;
  }, expiry);
  if (keyboard) await timer.focus();
  else await timer.hover();
  const tooltip = page.locator(".kumo-tooltip-popup").filter({ visible: true });
  await tooltip.waitFor();
  assert.equal(await tooltip.innerText(), expected);
}

async function checkSessionNavigation() {
  const secondId = "b".repeat(32);
  const offlineId = "c".repeat(32);
  const secondName = "Studio laptop";
  const offlineName = "Office PC";
  update(d => d.devices.push(
    { id: secondId, name: secondName, type: "laptop", ownerId: "owner", credentialHash: hashToken(credential), settings: {} },
    { id: offlineId, name: offlineName, type: "desktop", ownerId: "owner", settings: {} },
  ));
  secondHost = await connectHost(secondId);
  for (const width of [1280, 390]) {
    const page = await openPage(ownerToken, width);
    await page.goto(origin + "/devices");
    const connect = page.getByRole("button", { name: `Connect to ${name} in Control mode` });
    await connect.press("Enter");
    await activeMode(page).waitFor();
    const switcher = page.getByRole("button", { name: `${name}. Switch device` });
    await switcher.focus();
    await page.keyboard.press("ArrowDown");
    const next = page.getByRole("menuitem", { name: secondName });
    await next.waitFor();
    assert.equal(await page.getByRole("menuitem", { name: offlineName }).count(), 0);
    await capture(page, `session-device-switcher-${width}`);
    await page.keyboard.press("Escape");
    await next.waitFor({ state: "hidden" });
    assert.ok(await switcher.evaluate(el => el === document.activeElement && el.matches(":focus-visible")));
    assert.equal(await page.getByRole("button", { name: "Show keyboard" }).count(), width === 390 ? 1 : 0);
    await page.keyboard.press("ArrowDown");
    await next.press("Enter");
    await page.waitForURL(`**/session/${secondId}?access=user`);
    await disconnect(page);
    await page.waitForURL(origin + "/devices");
    await page.goto(`${origin}/session/${offlineId}?access=user`);
    await page.waitForURL(`**/devices/${offlineId}`);
    await page.getByText(`${offlineName} is offline`, { exact: true }).waitFor();
    assert.ok(await page.getByRole("button", { name: /^Connect to/ }).isDisabled(), "an offline device can't be connected to");
    await capture(page, `session-offline-redirect-${width}`);
    await page.context().close();
  }
  secondHost.terminate();
  update(d => { d.devices = d.devices.filter(d => d.id !== secondId && d.id !== offlineId); });
}

try {
  await once(server, "listening");
  host = await connectHost();
  browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
  await checkSessionNavigation();
  const breadcrumbs = page => page.getByRole("navigation", { name: /breadcrumb/i });
  {
    const page = await openPage(ownerToken, 1280);
    const devicePath = "/devices/" + id;
    await page.goto(origin + devicePath);
    await breadcrumbs(page).getByRole("link", { name: "Devices", exact: true }).click();
    await page.waitForURL(origin + "/devices");
    await page.goto(origin + devicePath + "/settings");
    await page.getByRole("heading", { name: "General" }).waitFor();
    await capture(page, "device-settings");
    await breadcrumbs(page).getByRole("link", { name, exact: true }).click();
    await page.waitForURL(origin + devicePath);
    await page.goto(origin + devicePath + "/settings");
    const devicesCrumb = breadcrumbs(page).getByRole("link", { name: "Devices", exact: true });
    await devicesCrumb.focus();
    await devicesCrumb.press("Enter");
    await page.waitForURL(origin + "/devices");
    await page.goto(origin + "/settings/server");
    await page.getByRole("tab", { name: "Preferences" }).press("Enter");
    await page.waitForURL(origin + "/settings");
    await page.context().close();
  }
  const cases = [
    { key: "owner", grant: "full", access: "user", width: 1280, token: ownerToken },
    { key: "admin-member", grant: "full", access: "full", width: 1280, token: memberSession("admin") },
    { key: "full-member", grant: "user", access: "user", width: 1280, token: memberSession("full") },
    { key: "user-member", grant: "user", access: "user", width: 1280 },
    { key: "view-member", grant: "view", access: "view", width: 390 },
    { key: "touch-control", grant: "user", access: "user", width: 390 },
  ];
  for (const { key, grant, access, width, token = memberSession(username(grant)) } of cases) {
    const page = await openPage(token, width);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const trigger = chooseAccess(page);
    for (const [surface, path] of [["list", "/devices"], ["overview", "/devices/" + id]]) {
      await page.goto(origin + path);
      if (key === "user-member") {
        const timer = page.locator("header").getByTestId("access-countdown");
        await checkExpiryTooltip(page, timer, surface === "overview");
        await page.keyboard.press("Escape");
      }
      const primary = grant === "view" ? "view" : "user";
      const primaryConnect = page.getByRole("button", { name: `Connect to ${name} in ${modes[primary]} mode` });
      await primaryConnect.waitFor();
      if (grant === "view") {
        assert.equal(await trigger.count(), 0);
        continue;
      }
      await trigger.focus();
      await page.keyboard.press("ArrowDown");
      await modeItem(page, "view").waitFor();
      assert.equal(await modeItem(page, "full").count(), grant === "full" ? 1 : 0);
      assert.equal(await modeItem(page, "user").count(), 0);
      await capture(page, `${key}-${surface}`);
      await page.keyboard.press("Escape");
      await modeItem(page, "view").waitFor({ state: "hidden" });
      assert.ok(await trigger.evaluate(el => el === document.activeElement), "Escape restores focus");
    }
    // The search bar has one Connect entry for the device, at the default access and never above what this person has.
    await page.keyboard.press("Control+k");
    await page.getByPlaceholder("Search devices, pages and actions").fill(name);
    const entry = page.getByText(`Connect to ${name}`, { exact: true });
    await entry.first().waitFor();
    assert.equal(await entry.count(), 1, `${key}: one palette entry per device`);
    const entryText = await entry.evaluate(el => el.closest("[role=option]")?.textContent ?? "");
    assert.match(entryText, new RegExp(modes[grant === "view" ? "view" : "user"]), `${key}: the palette connects at the default access`);
    const paletteIcon = await entry.evaluate(el => el.closest("[role=option]")?.querySelector("svg path")?.getAttribute("d"));
    assert.equal(paletteIcon, powerPath, `${key}: the palette's Connect entry shows the power icon`);
    await page.keyboard.press("Escape");
    await entry.first().waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("button", { name: `More actions for ${name}` }).count(), key === "owner" || key === "admin-member" ? 1 : 0, "the Owner and Admins manage devices");
    if (access !== "full") {
      const primary = page.getByRole("button", { name: `Connect to ${name} in ${modes[access]} mode` });
      if (width < 640) await primary.tap();
      else await primary.press("Enter");
    } else {
      await trigger.focus();
      await page.keyboard.press("ArrowDown");
      const item = modeItem(page, access);
      await item.waitFor();
      const hasFocus = () => item.evaluate(el => el === document.activeElement);
      for (let step = 0; step < 3 && !(await hasFocus()); step++) await page.keyboard.press("ArrowDown");
      assert.ok(await hasFocus(), `Arrow keys reach ${modes[access]}`);
      await page.keyboard.press("Enter");
    }
    try {
      await page.waitForURL(`**/session/${id}?access=${access}`);
    } catch (cause) {
      throw new Error(`${key} connection stalled at ${page.url()}. ${errors.join(" ")} ${await page.locator("body").innerText()}`, { cause });
    }
    await activeMode(page, access).waitFor();
    const sessionTimer = page.locator("header").getByTestId("access-pill");
    if (key === "user-member") {
      await checkExpiryTooltip(page, sessionTimer);
      await capture(page, "session-expiry");
      await page.mouse.move(640, 400);
      await page.setViewportSize({ width: 390, height: 800 });
      const disconnectButton = page.getByRole("button", { name: "Disconnect", exact: true });
      const [timerBox, buttonBox] = await Promise.all([sessionTimer.boundingBox(), disconnectButton.boundingBox()]);
      assert.ok(timerBox && buttonBox && timerBox.y + timerBox.height <= buttonBox.y && buttonBox.x + buttonBox.width <= 390);
      assert.ok(await page.locator("header h1").evaluate(el => el.clientWidth > 0));
      await capture(page, "session-expiry-mobile");
      await page.setViewportSize({ width, height: 800 });
    } else if (key !== "touch-control") {
      assert.equal(await sessionTimer.count(), 0);
    }
    assert.equal(starts.at(-1).access, access);
    assert.equal(starts.at(-1).permissions.input, access !== "view");
    const canvas = viewer(page).locator("canvas");
    const inputCount = inputs.length;
    await canvas.press("a");
    if (access === "view") assert.equal(inputs.length, inputCount, "view only has no keyboard input");
    else assert.ok(inputs.slice(inputCount).includes("down 65"));
    if (key === "owner") {
      const startCount = starts.length;
      const disconnected = once(host, "close");
      host.terminate();
      await disconnected;
      await page.getByText("Reconnecting", { exact: true }).waitFor();
      host = await connectHost();
      await activeMode(page, "view").waitFor();
      assert.equal(starts.length, startCount + 1);
      assert.equal(starts.at(-1).access, access, "reconnect keeps the selected cap");
    }
    await capture(page, `${key}-session`);
    await disconnect(page);
    await page.waitForURL(`**/devices/${id}`);
    assert.deepEqual(errors, []);
    await page.context().close();
  }

  const owner = await openPage(ownerToken, 1280);
  const member = await openPage(memberSession(username("full")), 1280);
  const policyStatus = await owner.evaluate(id => fetch(`/api/devices/${id}/policy`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requireApproval: true, privacy: { clipboard: true, files: true, audio: true, elevated: true } }),
  }).then(res => res.status), id);
  assert.equal(policyStatus, 204);
  member.setDefaultTimeout(12000);
  await member.goto(origin + "/devices");
  await member.getByRole("button", { name: `Connect to ${name} in Control mode` }).click();
  await member.getByRole("heading", { name: "Waiting for approval" }).waitFor();
  await owner.goto(origin + "/devices");
  await owner.getByText("Test Member wants to connect", { exact: true }).waitFor();
  for (const width of [1280, 390]) {
    await owner.setViewportSize({ width, height: 800 });
    // The page lays out for the new width a frame or two later.
    await owner.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await owner.getByText("Test Member wants to connect", { exact: true }).waitFor();
    for (const name of ["Approve", "Decline"]) {
      const control = owner.getByRole("button", { name, exact: true });
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width, `${name} fits at ${width}px`);
    }
    await capture(owner, `owner-approval-${width}`);
  }
  await owner.getByRole("button", { name: "Decline", exact: true }).click();
  await owner.getByRole("dialog").getByRole("button", { name: "Decline", exact: true }).click();
  await member.getByRole("heading", { name: "Couldn't connect to " + name }).waitFor();
  await member.waitForTimeout(400);
  await member.getByRole("button", { name: "Try again" }).click();
  await member.getByRole("heading", { name: "Waiting for approval" }).waitFor();
  await owner.getByRole("button", { name: "Approve", exact: true }).click();
  await activeMode(member, "user").waitFor();
  // This User's stored elevated keys are ignored: only an Admin account gets them, so the engine runs in user mode.
  assert.equal(starts.at(-1).access, "user");
  assert.equal(starts.at(-1).admin, false);
  assert.equal(starts.at(-1).permissions.elevated, false);
  // From Devices the admin can cancel or confirm replacing this exact session.
  await owner.goto(origin + "/devices");
  await owner.getByRole("button", { name: "Add device", exact: true }).waitFor();
  const connect = owner.getByRole("button", { name: `Connect to ${name} in Control mode` });
  try {
    await connect.focus();
  } catch (cause) {
    throw new Error(`The takeover button did not appear at ${owner.url()}: ${await owner.locator("body").innerText()}`, { cause });
  }
  await owner.keyboard.press("Enter");
  const takeover = owner.getByRole("dialog", { name: "End their session and connect?" });
  await takeover.waitFor();
  await capture(owner, "takeover-confirmation-mobile");
  const before = starts.length;
  await owner.keyboard.press("Escape");
  await takeover.waitFor({ state: "hidden" });
  assert.equal(starts.length, before);
  await activeMode(member, "user").waitFor();
  await connect.click();
  await takeover.getByRole("button", { name: "End and connect" }).click();
  await owner.waitForURL(`**/session/${id}?access=user`);
  await activeMode(owner, "user").waitFor();
  assert.equal(starts.length, before + 1);
  await activeMode(member, "user").waitFor({ state: "hidden" });
  await disconnect(owner);
  await owner.goto(origin + `/devices/${id}/settings`);
  await owner.getByRole("button", { name: "Edit", exact: true }).waitFor();
  // The save bar appears only once something changed.
  assert.equal(await owner.getByRole("button", { name: "Save changes" }).count(), 0);
  console.log("Connect access passed for the Owner, an Admin and three Users, including keyboard, touch, reconnect and owner approval.");
} finally {
  await browser?.close();
  host?.terminate();
  secondHost?.terminate();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
