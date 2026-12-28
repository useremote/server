// The notification panel: reading, deleting, answering, the keyboard and a phone. Build the dashboard first.
// REMOTE_EVIDENCE=<dir> saves screenshots.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const temp = mkdtempSync(join(tmpdir(), "remote-notifications-ui-"));
const port = Number(process.env.REMOTE_TEST_NOTIFICATIONS_UI_PORT ?? 52847);
const origin = `http://localhost:${port}`;
process.env.REMOTE_ORIGIN = origin;
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
const { createApp } = await import("../server/app.ts");
const { createSession, load, update } = await import("../server/store.ts");
const { notify } = await import("../server/notifications.ts");
const id = "a".repeat(32);
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id, name: "Living room PC", ownerId: "owner", type: "desktop", credentialHash: "0".repeat(64), settings: {} });
  d.members = [{ id: "peter", username: "peter", name: "Peter", createdAt: new Date().toISOString(), waiting: { until: Date.now() + 3600_000, createdBy: "owner" } }];
});
const now = Date.now(), minute = 60_000;
notify(["owner"], { kind: "presence", title: "Living room PC is offline", deviceId: id }, now - 3 * 24 * 60 * minute);
notify(["owner"], { kind: "control", title: "Grace took control of Living room PC", deviceId: id }, now - 12 * minute);
notify(["owner"], { kind: "device", title: "Robert added Workshop PC" }, now - 5 * minute);
notify(["owner"], { kind: "approval", key: "account:peter", ref: "peter", state: "pending", title: "Peter is waiting for approval" }, now - 20 * minute);
const token = createSession(load().revision);
const server = createApp().listen(port, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });

async function pageFor(width, dark = false) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce", hasTouch: width < 500, colorScheme: dark ? "dark" : "light" });
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => { throw e; });
  await page.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: { "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict` } }));
  await page.goto(`${origin}/test-cookie`);
  await page.route("**/api/update**", route => route.fulfill({ json: { current: "1.0.0", releases: [] } }));
  await page.goto(origin + "/devices");
  return page;
}
const shot = async (page, name) => {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name + " has no sideways scroll");
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, name + ".png"), animations: "disabled" });
};
const focused = page => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));

try {
  const page = await pageFor(1280);
  const bell = page.getByRole("button", { name: /^Notifications/ });
  await page.getByRole("button", { name: "Notifications, 4 unread" }).click();
  const list = page.getByRole("list", { name: "Notifications" });
  const row = text => list.getByRole("listitem").filter({ hasText: text });
  await list.waitFor();
  // What needs an answer comes first, whatever its age. Then the newest.
  const titles = (await list.getByRole("listitem").allInnerTexts()).map(t => t.replace(/^New\.\s*/, ""));
  assert.match(titles[0], /^Peter is waiting/);
  assert.match(titles[1], /^Robert added/);
  assert.match(titles[3], /^Living room PC is offline/);
  // Times are words, with the exact time on hover.
  await row("Robert added").getByText("5 minutes ago").waitFor();
  assert.match(await row("is offline").innerText(), / at \d/);
  // The heading isn't one of the rows: it is larger, in its own bar, with Clear all and an x.
  const heading = page.getByRole("heading", { name: "Notifications" });
  const size = locator => locator.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(await size(heading) > await size(row("Robert added").getByText("Robert added Workshop PC")), "the heading is larger than a title");
  await page.getByRole("button", { name: "Notifications, 1 unread" }).waitFor();
  assert.equal(await list.locator("[data-unread]").count(), 4, "what was new stays marked while the list is open");
  await shot(page, "notifications");
  // A request can't be deleted before it is answered.
  assert.equal(await row("Peter is waiting").getByRole("button", { name: /^Delete/ }).count(), 0);

  // Delete one with the keyboard: the next row's x takes the focus.
  await page.getByRole("button", { name: "Delete notification: Robert added Workshop PC" }).focus();
  await page.keyboard.press("Enter");
  await row("Robert added").waitFor({ state: "detached" });
  assert.equal(await focused(page), "Delete notification: Grace took control of Living room PC");
  await page.reload();
  await bell.click();
  await list.waitFor();
  assert.equal(await row("Robert added").count(), 0, "it stays deleted after a reload");

  // A title leads to the device.
  await row("Grace took").getByRole("link").click();
  await page.waitForURL(`${origin}/devices/${id}`);
  await list.waitFor({ state: "detached" });

  // A failed delete says so and brings the row back.
  await bell.click();
  await page.route("**/api/notifications/*", route => route.request().method() === "DELETE" ? route.fulfill({ status: 500, json: { error: "The disk is full." } }) : route.fallback());
  await page.getByRole("button", { name: "Delete notification: Grace took control of Living room PC" }).click();
  await page.getByText("Couldn't delete the notification", { exact: true }).waitFor();
  await row("Grace took").waitFor();
  await page.unroute("**/api/notifications/*");

  // Clear all keeps the request.
  if (!(await list.isVisible())) await bell.click();
  await page.getByRole("button", { name: "Clear all" }).click();
  await row("Grace took").waitFor({ state: "detached" });
  assert.equal(await list.getByRole("listitem").count(), 1);
  assert.equal(await page.getByRole("button", { name: "Clear all" }).count(), 0, "nothing left to clear");
  assert.equal(await focused(page), "Close notifications");

  // Answering it leaves a result that can be deleted, and then the panel is empty.
  assert.equal(await row("Peter is waiting").getByText("Waiting", { exact: true }).count(), 0, "its title and buttons say it");
  await row("Peter is waiting").getByRole("button", { name: "Decline" }).click();
  await row("Peter is waiting").getByText("Declined").waitFor();
  await page.getByRole("button", { name: /^Delete notification: Peter/ }).click();
  await page.getByText("No notifications", { exact: true }).waitFor();
  await shot(page, "notifications-empty");
  await page.getByRole("button", { name: "Close notifications" }).click();
  await page.getByText("No notifications", { exact: true }).waitFor({ state: "detached" });
  // One that arrives while the page is open shows on the bell at once.
  notify(["owner"], { kind: "security", title: "Living room PC was locked", deviceId: id, body: "Someone at the computer used the emergency lock." });
  await page.getByRole("button", { name: "Notifications, 1 unread" }).click();
  await row("was locked").getByText("Just now").waitFor();
  await page.keyboard.press("Escape");
  await list.waitFor({ state: "detached" });
  await page.close();

  const phone = await pageFor(390, true);
  await phone.getByRole("button", { name: /^Notifications/ }).tap();
  await phone.getByText("Living room PC was locked").waitFor();
  const box = await phone.getByRole("dialog").boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, "the panel fits a phone");
  await shot(phone, "notifications-phone");
  await phone.getByRole("button", { name: /^Delete notification/ }).tap();
  await phone.getByText("No notifications", { exact: true }).waitFor();
  console.log("Notifications: order, times, reading, deleting one and all, a failed delete, answering, the keyboard, live updates and a phone passed");
} finally {
  await browser.close();
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
