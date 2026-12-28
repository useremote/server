// People > Invitations: links nobody has used yet, with who made them, a live countdown, Copy link, Copy PIN and Delete.
// Offline: a temporary data folder, a headless browser, nothing mailed. Set REMOTE_EVIDENCE to a folder to keep screenshots.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "remote-invitations-ui-"));
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = "http://localhost:4721";
const origin = process.env.REMOTE_ORIGIN;
const { createApp } = await import("../server/app.ts");
const { update, load, memberSession, hashToken } = await import("../server/store.ts");
const server = createApp().listen(4721, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
const errors = [];

async function open(token, { width = 1280, height = 900, scheme = "light", invitations = true } = {}) {
  const context = await browser.newContext({ reducedMotion: "reduce", viewport: { width, height }, colorScheme: scheme });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await page.goto(`${origin}/test-cookie`);
  await page.goto(origin + "/users");
  if (invitations) await page.getByRole("heading", { name: "Invitations", exact: true }).waitFor();
  else await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  return page;
}
const shot = async (page, name) => {
  await page.waitForTimeout(300);
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, name + ".png"), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
};
/** Creates an invitation as the session's account, the way the dialog does. */
async function invite(page, body) {
  return page.evaluate(body => fetch("/api/invitations", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ access: "user", delivery: "copy", ...body }) }).then(r => r.json()), body);
}

try {
  update(d => {
    d.owner = { id: "server", userId: "owner-id", name: "Olive Owner", username: "olive" };
    for (const [id, name] of [["a".repeat(32), "Studio desktop"], ["b".repeat(32), "Living room PC"], ["c".repeat(32), "Build server"]])
      d.devices.push({ id, name, ownerId: "owner-id", type: "desktop", settings: {} });
    d.members = [{ id: "admin-a", username: "alice", name: "Alice Admin", role: "Admin", createdAt: new Date().toISOString() }];
    for (const device of d.devices) d.grants.push({ id: "admin-a-" + device.id, userId: "admin-a", deviceId: device.id, access: "full",
      accepted: true, expiresAt: null, inviteUntil: 0, permissions: { clipboard: true, files: true, elevated: true, terminal: true } });
  });
  const { createSession } = await import("../server/store.ts");
  const ownerToken = createSession(load().revision, undefined, "", "", undefined, "passkey");
  const adminToken = memberSession("admin-a", undefined, "", "", undefined, "passkey");

  // With nothing outstanding the section is not on the page at all.
  const owner = await open(ownerToken, { invitations: false });
  await owner.waitForTimeout(500);
  assert.equal(await owner.getByRole("heading", { name: "Invitations" }).count(), 0);
  assert.equal(await owner.getByText(/No pending invitations|nobody has used yet/).count(), 0);
  await shot(owner, "invitations-empty-1280");

  const dana = await invite(owner, { deviceIds: ["a".repeat(32)], label: "Ignored label" });
  await invite(owner, { deviceIds: [] });
  const admin = await open(adminToken, { invitations: false });
  const fromAlice = await invite(admin, { deviceIds: ["b".repeat(32), "c".repeat(32)] });
  // One link from before links were kept: it can't be copied, only deleted.
  const legacy = await invite(owner, { role: "Admin", deviceIds: [] });
  const legacyDigest = hashToken(new URL(legacy.url).hash.slice(1));
  update(d => {
    for (const grant of d.grants.filter(g => g.digest === legacyDigest)) {
      delete grant.sealed;
      grant.label = "Archived label";
    }
  });

  await owner.reload();
  const rows = owner.getByTestId("invitation-row");
  await rows.nth(3).waitFor();
  assert.equal(await rows.count(), 4, "the Owner sees every invitation");
  const text = await owner.locator("section", { has: owner.getByRole("heading", { name: "Invitations" }) }).innerText();
  for (const shown of ["Studio desktop", "Admin", "Alice Admin", "Olive Owner (you)", "No devices", "Living room PC, Build server"])
    assert.ok(text.includes(shown), shown);
  assert.doesNotMatch(text, /Ignored label|Archived label|nobody has used yet/);
  // The link and PIN are never on the page.
  const page = await owner.content();
  for (const made of [dana, fromAlice]) {
    assert.ok(!page.includes(new URL(made.url).hash.slice(1)), "no token on the page");
    assert.ok(!text.includes(made.pin), "no PIN on the page");
  }
  // Unclaimed links aren't people.
  assert.equal(await owner.getByText("Unclaimed invitation").count(), 0);
  // The countdown ticks, and the exact time is on hover.
  const timer = rows.first().getByRole("timer");
  assert.match(await timer.innerText(), /^(9|10):\d\d$/);
  const before = await timer.innerText();
  await owner.waitForTimeout(1200);
  assert.notEqual(await timer.innerText(), before, "it ticks");
  await timer.hover();
  await owner.locator("[data-side=top]").getByText(/^Expires (today|tomorrow|on) .*\d:\d\d/).first().waitFor();
  await shot(owner, "invitations-owner-1280");
  await owner.mouse.move(0, 0);

  // Copy PIN and Copy link put exactly what was made on the clipboard.
  const danaRow = rows.filter({ hasText: "Studio desktop" });
  await danaRow.getByRole("button", { name: "Copy PIN for Studio desktop" }).click();
  await owner.getByText("PIN copied", { exact: true }).waitFor();
  assert.equal(await owner.evaluate(() => navigator.clipboard.readText()), dana.pin);
  await danaRow.getByRole("button", { name: "Copy link for Studio desktop" }).click();
  await owner.getByText("Link copied", { exact: true }).waitFor();
  assert.equal(await owner.evaluate(() => navigator.clipboard.readText()), dana.url);
  // The old link offers no copy.
  const oldRow = rows.filter({ hasText: "No devices" }).filter({ has: owner.getByText("Admin", { exact: true }) });
  assert.equal(await oldRow.getByRole("button", { name: /^Copy/ }).count(), 0);
  await oldRow.getByText("Can't copy").waitFor();

  // An Admin sees only their own.
  await admin.reload();
  await admin.getByTestId("invitation-row").first().waitFor();
  assert.equal(await admin.getByTestId("invitation-row").count(), 1);
  assert.ok((await admin.getByTestId("invitation-row").innerText()).includes("Living room PC, Build server"));
  await shot(admin, "invitations-admin-1280");

  // Narrow screens stack each invitation, with every action in reach.
  const narrow = await open(ownerToken, { width: 390 });
  await narrow.getByTestId("invitation-row").nth(3).waitFor();
  await narrow.getByTestId("invitation-row").first().scrollIntoViewIfNeeded();
  await shot(narrow, "invitations-owner-390");
  const dark = await open(ownerToken, { scheme: "dark" });
  await dark.getByTestId("invitation-row").nth(3).waitFor();
  await shot(dark, "invitations-owner-1280-dark");

  // The invite dialog has no label. A new Admin invitation shows its PIN in a box with a copy button.
  await owner.getByRole("button", { name: "Invite someone", exact: true }).first().click();
  const dialog = owner.getByRole("dialog", { name: "Invite someone" });
  assert.equal(await dialog.getByLabel("Label").count(), 0);
  await dialog.getByRole("button", { name: "Advanced", exact: true }).click();
  await dialog.getByRole("combobox", { name: "Role" }).click();
  await owner.getByRole("option", { name: "Admin" }).click();
  await dialog.getByRole("button", { name: "Create invitation" }).click();
  const ready = owner.getByRole("dialog", { name: "Invitation ready" });
  const shownPin = await ready.getByRole("group", { name: "PIN" }).locator("code").innerText();
  assert.match(shownPin, /^[0-9A-F]{6}$/);
  await ready.getByRole("button", { name: "Copy PIN" }).click();
  assert.equal(await owner.evaluate(() => navigator.clipboard.readText()), shownPin);
  await shot(owner, "invite-dialog-pin-1280");
  await owner.keyboard.press("Escape");
  await ready.waitFor({ state: "hidden" });

  const guest = await browser.newContext({ reducedMotion: "reduce" });
  for (const viewport of [{ width: 1280, height: 400 }, { width: 390, height: 500 }]) {
    const short = await guest.newPage();
    await short.setViewportSize(viewport);
    await short.goto(dana.url);
    await short.getByRole("button", { name: "Use a password" }).click();
    const formEnd = short.getByRole("button", { name: "Create account", exact: true });
    await short.getByLabel(/^Confirm password\*?$/).fill("a long enough password");
    await formEnd.scrollIntoViewIfNeeded();
    assert.equal(await formEnd.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), true);
    assert.ok(await short.locator("main").evaluate(el => el.scrollTop > 0), "the invitation scrolls in a short viewport");
    if (process.env.REMOTE_EVIDENCE) {
      await short.screenshot({ path: join(process.env.REMOTE_EVIDENCE, `invitation-short-${viewport.width}x${viewport.height}.png`) });
    }
    const heading = short.getByRole("heading", { name: "You're invited to Remote" });
    await heading.scrollIntoViewIfNeeded();
    assert.equal(await heading.evaluate(el => el.getBoundingClientRect().top >= 0), true);
    await short.close();
  }
  await guest.close();

  // Delete asks first, then the link stops working.
  await danaRow.getByRole("button", { name: "Delete the invitation for Studio desktop" }).click();
  const confirm = owner.getByRole("dialog", { name: "Delete invitation?" });
  await confirm.getByText("Its link and PIN stop working now.", { exact: true }).waitFor();
  await shot(owner, "invitations-delete-1280");
  await confirm.getByRole("button", { name: "Delete invitation" }).click();
  await owner.getByText("Invitation deleted", { exact: true }).waitFor();
  await rows.filter({ hasText: "Studio desktop" }).waitFor({ state: "detached" });
  const opened = await owner.evaluate(token => fetch("/api/invitations/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }).then(r => r.status),
    new URL(dana.url).hash.slice(1));
  assert.equal(opened, 403);
  // Keyboard: the actions are reachable with Tab.
  // Claim two invitations without devices. Decisions must work even though there is no device grant.
  for (const username of ["approve-me", "decline-me"]) {
    const made = await invite(owner, { deviceIds: [] });
    const claimed = await fetch(origin + "/api/member/register", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        token: new URL(made.url).hash.slice(1), pin: made.pin,
        name: username, username, password: "test-only invitation password",
      }),
    });
    assert.equal(claimed.status, 200);
  }
  await narrow.reload();
  const approval = narrow.getByRole("row").filter({ hasText: "approve-me" });
  await approval.getByText("Waiting for approval").waitFor();
  const approve = approval.getByRole("button", { name: "Approve", exact: true });
  assert.equal(await approval.getByRole("button", { name: /^More for/ }).count(), 0, "Approve and Decline are all there is to do");
  const [badge, button] = await Promise.all([approval.getByText("Waiting for approval").boundingBox(), approve.boundingBox()]);
  assert.ok(badge && button && badge.y + badge.height <= button.y);
  assert.ok(button.width >= 24 && button.height >= 24);
  await shot(narrow, "users-awaiting-approval-390");
  await approve.press("Enter");
  const approveDialog = narrow.getByRole("dialog", { name: "Approve approve-me?" });
  await approveDialog.waitFor();
  await shot(narrow, "users-approve-dialog-390");
  await narrow.keyboard.press("Escape");
  await approveDialog.waitFor({ state: "hidden" });
  assert.ok(await approve.evaluate(el => el === document.activeElement));
  await approve.press("Enter");
  await approveDialog.getByRole("button", { name: "Approve" }).click();
  await approval.getByText("Waiting for approval").waitFor({ state: "hidden" });
  assert.equal(load().members.find(m => m.username === "approve-me")?.waiting, undefined);
  assert.ok(load().members.some(m => m.username === "approve-me"));

  await narrow.getByRole("button", { name: /^Notifications/ }).press("Enter");
  const notification = narrow.getByRole("listitem").filter({ hasText: "decline-me" });
  await notification.getByRole("button", { name: "Decline" }).click();
  await notification.getByText("Declined", { exact: true }).waitFor();
  assert.ok(!load().members.some(m => m.username === "decline-me"));
  assert.deepEqual(errors, []);
  console.log("invitations UI: list, countdown, copy, Admin view, narrow, dark and delete verified");
} finally {
  await browser.close();
  server.close();
  rmSync(temp, { recursive: true, force: true });
}
