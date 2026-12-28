// Isolated history page check: temporary auth file, seeded sessions, no live data.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "remote-history-ui-"));
const evidence = process.env.REMOTE_EVIDENCE;
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = "http://localhost:52793";
const { createApp } = await import("../server/app.ts");
const { beginStream, finishStream, activity } = await import("../server/activity.ts");
const server = createApp().listen(52793, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
const page = await browser.newPage({ reducedMotion: "reduce", acceptDownloads: true });
page.setDefaultTimeout(4500);
const origin = process.env.REMOTE_ORIGIN;
const errors = [];
page.on("pageerror", e => errors.push(e.message));
const shot = async name => {
  await page.waitForTimeout(300);
  if (evidence) await page.screenshot({ path: join(evidence, name + ".png"), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name + " has no sideways scroll");
};
const rowsShown = () => page.locator("tbody tr").count();
try {
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.goto(origin);
  assert.equal(await page.evaluate(async () => fetch("/api/auth/setup/password", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "owner", name: "Owner", password: crypto.randomUUID() })
  }).then(r => r.status)), 200);
  const seed = [["full", "Owner", "Desk"], ["view", "ana", "Desk"], ["user", "ana", "Laptop"], [undefined, "Owner", "Laptop"]];
  seed.forEach(([mode, user, device], i) => {
    const id = String(i + 1).padStart(32, "0");
    beginStream(JSON.parse(readFileSync(process.env.REMOTE_AUTH_FILE, "utf8")).owner.id, id, user, user, device, Date.now() - (i + 1) * 3600_000, "=HYPERLINK(\"x\")", mode);
    finishStream(id, i === 1 ? "Idle timeout" : "Viewer disconnected");
  });
  const ownerId = JSON.parse(readFileSync(process.env.REMOTE_AUTH_FILE, "utf8")).owner.id;
  activity(ownerId, "Owner", "Device", "Device updated", "Desk", "", "127.0.0.1");
  await page.goto(origin + "/history");
  await page.getByRole("tab", { name: "Security" }).waitFor();
  assert.equal(await rowsShown(), 4);
  for (const label of ["Administrative", "View only", "Control", "Not recorded"]) await page.getByRole("cell", { name: label }).first().waitFor();

  await page.getByRole("combobox", { name: "Device", exact: true }).click();
  await page.getByRole("option", { name: "Desk", exact: true }).click();
  assert.equal(await rowsShown(), 2);
  await page.getByRole("combobox", { name: "Disconnect reason" }).click();
  await page.getByRole("option", { name: "Idle timeout" }).click();
  assert.equal(await rowsShown(), 1);
  await page.getByLabel("Date", { exact: true }).fill("2000-01-01");
  assert.equal(await rowsShown(), 0);
  await page.reload();
  await page.getByRole("tab", { name: "Security" }).waitFor();
  // Filters: access, then person.
  await page.getByRole("combobox", { name: "Access" }).click();
  await page.getByRole("option", { name: "View only" }).click();
  assert.equal(await rowsShown(), 1);
  await page.getByRole("combobox", { name: "Access" }).click();
  await page.getByRole("option", { name: "Any access" }).click();
  await page.getByRole("combobox", { name: "Person" }).click();
  await page.getByRole("option", { name: "ana", exact: true }).click();
  assert.equal(await rowsShown(), 2);
  await page.getByRole("combobox", { name: "Person" }).click();
  await page.getByRole("option", { name: "Everyone" }).click();

  // Safe export: formula cells neutralized.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export CSV" }).click()]);
  assert.match(download.suggestedFilename(), /^remote-sessions-\d{4}-\d{2}-\d{2}\.csv$/);
  const csv = readFileSync(await download.path(), "utf8");
  assert.ok(csv.startsWith("\ufeff\"Device\""));
  assert.ok(csv.includes("\"'=HYPERLINK(\"\"x\"\")\"") && !/(^|,)"=/m.test(csv), "formulas are neutralized");

  for (const width of [1440, 1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    if (width === 1440) assert.ok(await page.locator("table").evaluate(t => t.parentElement.scrollWidth <= t.parentElement.clientWidth), "every column fits");
    await shot("history-sessions-" + width);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Delete one, by keyboard; Escape cancels first.
  const del = page.getByRole("button", { name: /^Delete the Laptop connection/ }).first();
  await del.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").getByText("Delete this connection from history?").waitFor();
  await shot("history-delete-dialog");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await rowsShown(), 4);
  await del.click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete connection" }).click();
  await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 3);

  // Clear with confirmation.
  await page.getByRole("button", { name: "Clear history" }).click();
  await page.getByRole("dialog").getByText("All 3 past connections are deleted for good", { exact: false }).waitFor();
  await shot("history-clear-dialog");
  await page.getByRole("dialog").getByRole("button", { name: "Clear history" }).click();
  await page.getByText("No past connections yet").waitFor();
  assert.equal(await page.getByRole("button", { name: "Clear history" }).count(), 0, "an empty list has no toolbar");

  // Security lists the audit of both deletions; activity does not.
  await page.getByRole("tab", { name: "Security" }).click();
  await page.waitForURL("**/history/security");
  await page.locator("tbody").getByText("Session record deleted").waitFor();
  await page.locator("tbody").getByText("Past connections cleared").waitFor();
  await page.locator("tbody").getByText("Signed in").first().waitFor();
  assert.equal(await page.getByText("Owner signed in").count(), 0, "account kinds stay out of the text");
  assert.equal(await page.getByText("Device updated").count(), 0);
  await shot("history-security-1280");
  await page.setViewportSize({ width: 390, height: 800 });
  await shot("history-security-390");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("tab", { name: "Activity" }).click();
  await page.waitForURL("**/history/events");
  await page.getByText("Device updated").waitFor();
  assert.equal(await page.locator("tbody").getByText("Past connections cleared").count(), 0);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("history-activity-dark");
  // Clear activity: confirmed in a dialog, removes only activity, and the clearing shows up under Security.
  await page.getByRole("button", { name: "Clear activity" }).click();
  await page.getByRole("dialog").getByText("Past connections and security events stay. This action goes in the security log.", { exact: false }).waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Clear activity" }).click();
  await page.getByText("No activity yet").waitFor();
  await page.getByRole("tab", { name: "Security" }).click();
  await page.waitForURL("**/history/security");
  await page.locator("tbody").getByText("Activity cleared").waitFor();
  await page.locator("tbody").getByText("Past connections cleared").waitFor();
  assert.deepEqual(errors, []);
  console.log("history UI checks passed");
} finally {
  await browser.close();
  server.close();
  rmSync(temp, { recursive: true, force: true });
}
