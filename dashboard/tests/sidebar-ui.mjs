// The collapsible sidebar, in the dashboard, with temporary data: icons only, tooltips, kept per browser, stacked footer,
// keyboard. Then moving away from a page with unsaved changes, which asks first.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "remote-sidebar-ui-"));
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = "http://localhost:52794";
const { createApp } = await import("../server/app.ts");
const { update, memberSession } = await import("../server/store.ts");
const server = createApp().listen(52794, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
const origin = process.env.REMOTE_ORIGIN;
const errors = [];

/** A fresh browser profile: its own local storage, signed in as a new Owner on the first call. */
async function open(width, signUp = false) {
  const context = await browser.newContext({ reducedMotion: "reduce", viewport: { width, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.goto(origin);
  if (signUp) await page.evaluate(async password => fetch("/api/auth/setup/password", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "owner", name: "Owner", password }),
  }).then(r => r.status), crypto.randomUUID());
  return { context, page };
}
const sidebarWidth = page => page.locator("aside[data-sidebar=sidebar]").evaluate(el => Math.round(el.getBoundingClientRect().width));
const screenshot = async (page, name) => {
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, name + ".png"), animations: "disabled" });
};
const footer = page => page.locator('[data-sidebar="footer"]');
const captureFooter = async (page, role) => {
  if (process.env.REMOTE_EVIDENCE) await footer(page).screenshot({
    path: join(process.env.REMOTE_EVIDENCE, 'sidebar-footer-' + role + '.png'), animations: "disabled",
  });
};

async function assertSquare(controls) {
  for (const control of await controls.all()) {
    const { width, height, label } = await control.evaluate(el => {
      const { width, height } = el.getBoundingClientRect();
      return { width, height, label: el.getAttribute("aria-label") || el.textContent };
    });
    assert.ok(width > 0, `${label} is visible`);
    assert.equal(width, height, `${label} is square (${width} × ${height})`);
  }
}

try {
  const { context, page } = await open(1280, true);
  await page.goto(origin + "/users");
  await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  const toggle = page.getByRole("button", { name: /^(Collapse|Expand) sidebar$/ });
  assert.equal(await toggle.getAttribute("aria-label"), "Collapse sidebar");
  assert.ok(await sidebarWidth(page) > 200, "open by default");
  await page.getByRole("link", { name: "History", exact: true }).waitFor();
  const sidebar = page.locator("aside[data-sidebar=sidebar]");
  const iconActions = sidebar.locator('[data-sidebar="footer"] button[aria-label]:not([aria-label="Account menu"])');
  assert.equal(await iconActions.count(), 1, "nothing about updates while there is none");
  await assertSquare(iconActions);
  await screenshot(page, "sidebar-expanded");

  const ownerAccount = await page.getByRole("button", { name: "Account menu" }).boundingBox();
  await captureFooter(page, "owner");
  // An update adds its button at the end of the row, and the account makes room for it.
  const updateRoute = releases => route => route.fulfill({ json: { current: "0.1.0", channel: "stable", buildChannel: "stable", releases } });
  await page.unroute("**/api/update");
  await page.route("**/api/update", updateRoute([{ version: "0.2.0", name: "Remote 0.2.0", notes: "", url: "https://example.test", publishedAt: "2026-12-01T00:00:00Z" }]));
  await page.reload();
  const updateButton = page.getByRole("button", { name: "Update available: 0.2.0" });
  await updateButton.waitFor();
  assert.equal(await iconActions.count(), 2);
  await assertSquare(iconActions);
  const updateBox = await updateButton.boundingBox();
  const besideUpdate = await page.getByRole("button", { name: "Account menu" }).boundingBox();
  assert.equal(besideUpdate.width + updateBox.width + 4, ownerAccount.width);
  await captureFooter(page, "owner-update");

  update(d => {
    (d.members ??= []).push({ id: "member", username: "member", name: "Regular User", createdAt: new Date().toISOString() });
    d.devices.push({ id: "a".repeat(32), fingerprint: "local", type: "desktop", name: "Test desktop", settings: {} });
    d.grants.push({ id: "g-member", userId: "member", deviceId: "a".repeat(32), access: "user", accepted: true, expiresAt: null, inviteUntil: 0 });
  });
  const member = await open(1280);
  const token = memberSession("member", undefined, "", "", undefined, "passkey");
  await member.page.route(origin + "/test-cookie", route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await member.page.goto(origin + "/test-cookie");
  await member.page.goto(origin + "/devices");
  const memberAccount = footer(member.page).getByRole("button", { name: "Account menu" });
  await memberAccount.getByText("Regular User").waitFor();
  assert.equal(await footer(member.page).getByRole("button", { name: /updates?/i }).count(), 0);
  const memberSettings = footer(member.page).getByRole("button", { name: "Settings" });
  await assertSquare(memberSettings);
  const accountBox = await memberAccount.boundingBox();
  const settingsBox = await memberSettings.boundingBox();
  assert.equal(accountBox.width, ownerAccount.width, "the same room as an Owner without an update");
  assert.equal(accountBox.x + accountBox.width + 4, settingsBox.x, "the account sits 4px from Settings");
  assert.equal(settingsBox.x + settingsBox.width, updateBox.x + updateBox.width, "Settings reaches the end of the row");
  await captureFooter(member.page, "user");
  await member.context.close();

  // Collapse: icons only, the choice is kept, the footer stacks.
  await toggle.click();
  await page.locator("aside[data-state=collapsed]").waitFor();
  await page.waitForFunction(() => document.querySelector("aside[data-sidebar=sidebar]").getBoundingClientRect().width < 70);
  assert.equal(await toggle.getAttribute("aria-label"), "Expand sidebar");
  assert.equal(await page.evaluate(() => localStorage.getItem("remote.sidebar")), "collapsed");
  assert.equal(await page.getByText("Pinned", { exact: true }).count(), 0);
  const collapsedControls = sidebar.locator('a:visible, button:visible');
  assert.equal(await collapsedControls.count(), 8);
  await assertSquare(collapsedControls);
  await screenshot(page, "sidebar-collapsed");
  const spot = async name => { const box = await page.getByRole("button", { name, exact: true }).boundingBox(); return { x: Math.round(box.x), y: box.y }; };
  const [account, settings, updates] = [await spot("Account menu"), await spot("Settings"), await spot("Update available: 0.2.0")];
  assert.ok(account.y < settings.y && settings.y < updates.y, "account, settings and updates are stacked");
  assert.ok(Math.abs(account.x - settings.x) <= 2 && Math.abs(settings.x - updates.x) <= 2, "in one column");
  // Every item still has its name for a screen reader, and shows it in a tooltip.
  await page.getByRole("link", { name: "History", exact: true }).hover();
  await page.locator(".kumo-tooltip-popup", { hasText: "History" }).waitFor();
  await page.mouse.move(700, 500);
  await page.getByRole("button", { name: "Settings", exact: true }).hover();
  await page.locator(".kumo-tooltip-popup", { hasText: "Settings" }).waitFor();
  await page.mouse.move(700, 500);

  // Kept per browser: the same browser reloads collapsed, another browser starts open.
  await page.reload();
  await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  assert.equal(await toggle.getAttribute("aria-label"), "Expand sidebar");
  assert.ok(await sidebarWidth(page) < 70, "still icons only after a reload");
  await page.goto(origin + "/history");
  await page.getByRole("heading", { name: "History", exact: true }).waitFor();
  assert.ok(await sidebarWidth(page) < 70, "and on the next page");
  const other = await open(1280);
  await other.context.addCookies(await context.cookies());
  await other.page.goto(origin + "/users");
  await other.page.getByRole("button", { name: "Collapse sidebar" }).waitFor();
  await other.context.close();

  // The keyboard: the toggle works with Enter and keeps focus; items are reachable with Tab, and a focused icon shows its name.
  await toggle.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("aside[data-sidebar=sidebar]").getBoundingClientRect().width > 200);
  assert.equal(await toggle.getAttribute("aria-label"), "Collapse sidebar");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-sidebar")), "trigger", "focus stays on the toggle");
  assert.equal(await page.evaluate(() => localStorage.getItem("remote.sidebar")), "open");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("aside[data-sidebar=sidebar]").getBoundingClientRect().width < 70);
  await page.locator("body").click({ position: { x: 800, y: 600 } });
  const focused = [];
  for (let i = 0; i < 14 && focused.at(-1) !== "History"; i++) {
    await page.keyboard.press("Tab");
    focused.push(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim().slice(0, 40)));
  }
  assert.deepEqual(focused.slice(-3), ["Devices", "Users", "History"], "the collapsed items take focus in order: " + focused.join(" | "));
  await page.locator(".kumo-tooltip-popup", { hasText: "History" }).waitFor();
  assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "solid", "the focused item is outlined");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Account menu" }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Account" }).waitFor();
  await page.keyboard.press("Escape");

  // A phone keeps the sheet: the stored choice doesn't turn it into icons.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.reload();
  await page.getByRole("heading", { name: "History", exact: true }).waitFor();
  await page.getByRole("button", { name: /sidebar$/ }).click();
  await page.getByRole("link", { name: "Users", exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Users", exact: true }).innerText(), "Users", "labels show in the sheet");

  // Unsaved changes: a link and Back both ask. Cancel keeps the page and the change, Leave goes on.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(origin + "/users");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.waitForURL("**/settings");
  await page.getByRole("combobox", { name: "Theme", exact: true }).click();
  await page.getByRole("option", { name: "Dark", exact: true }).click();
  const leave = page.getByRole("dialog", { name: "Leave without saving?" });
  const at = () => new URL(page.url()).pathname;
  for (const go of [() => page.getByRole("link", { name: "History", exact: true }).click(), () => page.goBack()]) {
    await go();
    await leave.waitFor();
    await leave.getByRole("button", { name: "Cancel" }).click();
    await leave.waitFor({ state: "hidden" });
    assert.equal(at(), "/settings");
    assert.equal(await page.getByRole("button", { name: "Save changes" }).isVisible(), true, "the change is still there");
  }
  await page.goBack();
  await leave.getByRole("button", { name: "Leave without saving" }).click();
  await page.waitForURL("**/users");

  assert.deepEqual(errors, []);
  await context.close();
  console.log("Sidebar passed: icons only, tooltips, kept per browser, stacked footer, keyboard, phone sheet and unsaved changes.");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
