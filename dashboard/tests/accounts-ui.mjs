// Usernames, account deletion, the People page countdown and the Clock setting, in the dashboard, with temporary data.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "remote-accounts-ui-"));
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = "http://localhost:52793";
const { createApp } = await import("../server/app.ts");
const { update, load, memberSession, hashToken } = await import("../server/store.ts");
const { hashPassword } = await import("../server/password.ts");
const server = createApp().listen(52793, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
const page = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1280, height: 1000 } });
await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: process.env.REMOTE_ORIGIN });
page.setDefaultTimeout(6000);
const origin = process.env.REMOTE_ORIGIN;
const button = (name, scope = page) => scope.getByRole("button", { name, exact: true }).first();
const errors = [];
page.on("pageerror", e => errors.push(e.message));
const idOf = username => load().members?.find(m => m.username === username)?.id;
/** The passkey confirmation the dashboard asks for before deleting an account, as if it had just been done. */
const confirmedWithPasskey = () => update(d => { for (const s of Object.values(d.sessions)) { s.verifiedAt = Date.now(); s.verifiedWith = "passkey"; } });
const gone = async scope => scope.waitFor({ state: "hidden" });

try {
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.goto(origin);
  await page.evaluate(async password => fetch("/api/auth/setup/password", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "owner", name: "Owner", password }),
  }).then(r => r.status), crypto.randomUUID());
  update(d => d.devices.push({ id: "a".repeat(32), fingerprint: "local", type: "desktop", name: "Test desktop", ownerId: d.owner.userId ?? d.owner.id, settings: {} }));
  const seed = (username, name, access = "user", expiresAt = null) => update(d => {
    const id = "account-" + username;
    (d.members ??= []).push({ id, username, name, ...(expiresAt === null ? {} : { expiresAt }), createdAt: new Date().toISOString(), password: { hash: "x", changedAt: new Date().toISOString() } });
    d.grants.push({ id: "g-" + username, userId: id, deviceId: "a".repeat(32), access, accepted: true, expiresAt, inviteUntil: 0 });
  });
  seed("sam", "Sam Rivers", "user", Date.now() + 8 * 3600_000 + 3 * 60_000 + 30_000);
  seed("kim", "Kim Lee", "view");
  seed("lee", "Lee Park");
  const kimDevice = "b".repeat(32);
  update(d => d.devices.push({ id: kimDevice, name: "Kim’s laptop", ownerId: "account-kim", type: "laptop", settings: {} }));

  // Users show their roles, shared devices and a live countdown for temporary accounts.
  await page.goto(origin + "/users");
  await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  assert.equal(await page.getByRole("columnheader", { name: "Sign-in methods" }).count(), 0, "no sign-in methods column");
  const row = name => page.getByRole("row").filter({ hasText: name }).first();
  assert.deepEqual(await page.getByRole("columnheader").allInnerTexts(), ["Name", "Role", "Devices", "Last sign-in", "Actions"]);
  assert.equal(await row("Kim Lee").locator("td:visible").nth(1).innerText(), "User");
  assert.equal(await row("Lee Park").locator("td:visible").nth(1).innerText(), "User");
  assert.equal(await row("Owner").locator("td:visible").nth(1).innerText(), "Owner");
  // Shared and owned devices have their own column. The last sign-in column owns full dates.
  assert.equal(await row("Owner").locator("td:visible").nth(2).innerText(), "Test desktop");
  assert.equal(await row("Kim Lee").locator("td:visible").nth(2).innerText(), "Kim’s laptop (owner), Test desktop (View only)");
  assert.doesNotMatch(await row("Kim Lee").locator("td:visible").nth(0).innerText(), /Test desktop/);
  assert.doesNotMatch(await page.getByRole("table").innerText(), /Signed in |Access ends /);
  assert.equal(await button("Transfer ownership").count(), 0, "ownership is handed over in the server settings, not on this page");
  const pill = page.locator("[data-testid=access-pill]:visible").first();
  assert.match(await pill.innerText(), /^8:0[23]:\d\d$/, "hours, minutes and seconds, counting down");
  const first = await pill.innerText();
  await page.waitForTimeout(2200);
  assert.notEqual(await pill.innerText(), first, "it ticks");
  assert.equal(await page.locator("[data-testid=access-pill]").count(), 1, "one pill, for the one temporary account");

  await pill.focus();
  const tip = page.locator("[data-side=top]").getByText(/^Expires /).first();
  await tip.waitFor();
  assert.match(await tip.innerText(), /\d{1,2}:\d\d/);
  await page.keyboard.press("Escape");
  await page.goto(origin + "/settings/server");
  const advanced = button("Advanced");
  assert.equal(await button("Transfer ownership").isVisible(), false);
  await advanced.focus();
  await page.keyboard.press("Enter");
  // Transfer ownership lives in the server settings, for the Owner only.
  await button("Transfer ownership").waitFor();
  assert.equal(await advanced.getAttribute("aria-expanded"), "true");
  await button("Transfer ownership").click();
  const transfer = page.getByRole("dialog", { name: "Transfer ownership" });
  await transfer.waitFor();
  await page.keyboard.press("Escape");
  await transfer.waitFor({ state: "hidden" });

  // Another account's username: the old one is kept, and the row shows the new one.
  await page.goto(origin + "/users");
  await button("More for Lee Park").click();
  await page.getByRole("menuitem", { name: "Change username" }).click();
  const rename = page.getByRole("dialog", { name: "Change Lee Park's username" });
  await rename.getByLabel("New username").fill("lee.p");
  await button("Change username", rename).click();
  await gone(rename);
  assert.equal(load().members.find(m => m.id === "account-lee").username, "lee.p");
  assert.deepEqual(load().members.find(m => m.id === "account-lee").oldUsernames.map(o => o.username), ["lee"]);
  assert.equal(load().grants.find(g => g.id === "g-lee").userId, "account-lee", "grants stay with the account");
  await row("Lee Park").getByText("lee.p").first().waitFor();
  // A taken name is said plainly.
  await button("More for Lee Park").click();
  await page.getByRole("menuitem", { name: "Change username" }).click();
  await rename.getByLabel("New username").fill("kim");
  await button("Change username", rename).click();
  await page.getByText("That username is taken", { exact: false }).first().waitFor();
  await page.keyboard.press("Escape");
  await gone(rename);

  // Deleting an account needs the username typed, then a passkey or authenticator code.
  await page.reload();
  await button("More for Kim Lee").click();
  await page.getByRole("menuitem", { name: "Delete account" }).click();
  const del = page.getByRole("dialog", { name: "Delete Kim Lee's account?" });
  await del.waitFor();
  await del.getByText("Kim’s laptop", { exact: true }).waitFor();
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "account-delete-dialog.png") });
  await button("Copy username", del).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "kim");
  const confirm = button("Delete account", del);
  assert.equal(await confirm.isDisabled(), true);
  await del.getByLabel("Type the username to confirm").fill("kimm");
  assert.equal(await confirm.isDisabled(), true, "the username has to match");
  await del.getByLabel("Type the username to confirm").fill("kim");
  await del.locator("button:enabled", { hasText: "Delete account" }).waitFor();
  confirmedWithPasskey();
  await confirm.click();
  await gone(del);
  assert.ok(!load().members.some(m => m.id === "account-kim"));
  assert.ok(!load().grants.some(g => g.userId === "account-kim"));
  assert.ok(!load().devices.some(d => d.id === kimDevice), "deleting the account unpairs its device");
  await page.getByRole("row").filter({ hasText: "Kim Lee" }).waitFor({ state: "detached" });
  await page.goto(origin + "/history/events").catch(() => {});

  // Your own username, and your own account. The Owner can change a username, and can't delete the account.
  await page.goto(origin + "/settings/account");
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await button("Delete account").isDisabled(), true, "the Owner transfers ownership first");
  await button("Delete account").focus();
  await page.getByText("Transfer ownership first, in the Server tab under Advanced.", { exact: true }).waitFor();
  await button("Delete account").click({ force: true });
  assert.equal(await page.getByRole("dialog").count(), 0, "nothing opens for the Owner");
  await button("Change username").click();
  const own = page.getByRole("dialog", { name: "Change your username" });
  await own.getByLabel("New username").fill("mattmir");
  await button("Change username", own).click();
  await gone(own);
  assert.equal(load().owner.username, "mattmir");
  assert.deepEqual(load().owner.oldUsernames.map(o => o.username), ["owner"]);
  await page.getByText("mattmir", { exact: true }).first().waitFor();

  // A member deletes their own account: username typed, passkey confirmed, signed out, gone.
  const member = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1280, height: 900 } });
  member.setDefaultTimeout(6000);
  member.on("pageerror", e => errors.push(e.message));
  await member.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  const token = memberSession(idOf("sam"), undefined, "", "", undefined, "passkey");
  await member.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await member.goto(`${origin}/test-cookie`);
  await member.goto(origin + "/settings/account");
  await member.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await button("Delete account", member).click();
  const mine = member.getByRole("dialog", { name: "Delete your account?" });
  await member.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await button("Copy username", mine).click();
  assert.equal(await member.evaluate(() => navigator.clipboard.readText()), "sam");
  await mine.getByLabel("Type the username to confirm").fill("sam");
  confirmedWithPasskey();
  await button("Delete account", mine).click();
  await member.waitForURL("**/sign-in**");
  assert.ok(!load().members.some(m => m.id === "account-sam"));
  assert.ok(!Object.values(load().sessions).some(s => s.member === "account-sam"));
  await member.close();

  // Deleting your own account asks for what the account has, and only that. The password is "test-password-1".
  const real = { hash: await hashPassword("test-password-1"), changedAt: new Date().toISOString() };
  const sessionFor = async (username, name, how, extra, stale = true) => {
    update(d => {
      const id = "account-" + username;
      (d.members ??= []).push({ id, username, name, createdAt: new Date().toISOString(), ...extra });
      d.grants.push({ id: "g-" + username, userId: id, deviceId: "a".repeat(32), access: "user", accepted: true, expiresAt: null, inviteUntil: 0 });
    });
    const token = memberSession("account-" + username, undefined, "", "", undefined, how);
    if (stale) update(d => { d.sessions[hashToken(token)].verifiedAt = Date.now() - 3600_000; });
    const p = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1280, height: 900 } });
    p.setDefaultTimeout(6000);
    p.on("pageerror", e => errors.push(e.message));
    await p.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
    await p.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
      "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    } }));
    await p.goto(`${origin}/test-cookie`);
    await p.goto(origin + "/settings/account");
    await p.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await button("Delete account", p).click();
    const dialog = p.getByRole("dialog", { name: "Delete your account?" });
    await dialog.getByLabel("Type the username to confirm").fill(username);
    return { p, dialog };
  };
  const confirmDialog = p => p.getByRole("dialog", { name: "Confirm it's you" });

  // Password only: the confirmation is the password, with no passkey button and no authenticator code.
  {
    const { p, dialog } = await sessionFor("lou", "Lou Ray", "password", { password: real });
    await button("Delete account", dialog).click();
    const ask = confirmDialog(p);
    await ask.waitFor();
    assert.equal(await ask.getByLabel("Password").count(), 1, "the password is asked for");
    assert.equal(await ask.getByLabel("Six-digit code").count(), 0, "no authenticator app, no code");
    assert.equal(await button("Continue with passkey", ask).count(), 0, "no passkey, no passkey button");
    if (process.env.REMOTE_EVIDENCE) await p.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "account-delete-password-only.png") });
    await ask.getByLabel("Password").fill("test-password-1");
    await button("Confirm", ask).click();
    await p.waitForURL("**/sign-in**");
    assert.ok(!load().members.some(m => m.id === "account-lou"));
    await p.close();
  }
  // A passkey and a password but no authenticator app: only the passkey counts, so only the passkey is offered.
  {
    const { p, dialog } = await sessionFor("ray", "Ray Fox", "password", { password: real, passkeys: [{ id: "k1", name: "Key", kind: "manager", publicKey: "x", counter: 0, createdAt: new Date().toISOString() }] });
    await button("Delete account", dialog).click();
    const ask = confirmDialog(p);
    await ask.waitFor();
    assert.equal(await ask.getByLabel("Password").count(), 0, "a password alone is refused, so it isn't offered");
    await button("Continue with passkey", ask).waitFor();
    if (process.env.REMOTE_EVIDENCE) await p.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "account-delete-passkey-only.png") });
    await button("Cancel", ask).click();
    assert.ok(load().members.some(m => m.id === "account-ray"), "cancelling keeps the account");
    await p.close();
  }
  // A passkey that stopped working: an old sign-in asks for the password in a popup, then deletes it.
  {
    const { p, dialog } = await sessionFor("kim", "Kim Lee", "password", { password: real, passkeys: [{ id: "k2", name: "Broken key", kind: "manager", publicKey: "x", counter: 0, createdAt: new Date().toISOString() }] });
    await button("Cancel", dialog).click();
    update(d => { for (const s of Object.values(d.sessions)) if (s.member === "account-kim") s.verifiedAt = Date.now() - 3600_000; });
    const kim = () => load().members.find(m => m.id === "account-kim");
    const askToDelete = async () => {
      await button("More for Broken key", p).click();
      await p.getByRole("menuitem", { name: "Delete" }).click();
      await button("Delete", p.getByRole("alertdialog").or(p.getByRole("dialog")).filter({ hasText: "Delete Broken key?" })).click();
      await confirmDialog(p).waitFor();
    };
    await askToDelete();
    await button("Cancel", confirmDialog(p)).click();
    await confirmDialog(p).waitFor({ state: "hidden" });
    assert.equal(kim().passkeys.length, 1, "cancelling keeps the passkey");
    await askToDelete();
    if (process.env.REMOTE_EVIDENCE) await p.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "passkey-delete-confirm.png") });
    await confirmDialog(p).getByLabel("Password").fill("test-password-1");
    await button("Confirm", confirmDialog(p)).click();
    await p.getByText("Passkey deleted").first().waitFor();
    assert.equal(kim().passkeys.length, 0);
    // The last way to sign in can't be deleted, so the dialog leads to setting a password instead.
    update(d => { const m = d.members.find(x => x.id === "account-kim"); m.password = null; m.passkeys = [{ id: "k3", name: "Only key", kind: "manager", publicKey: "x", counter: 0, createdAt: new Date().toISOString() }]; });
    await p.reload();
    await button("More for Only key", p).click();
    await p.getByRole("menuitem", { name: "Delete" }).click();
    const last = p.getByRole("dialog").filter({ hasText: "Delete Only key?" });
    await last.getByText("This is your only way to sign in. Set a password first.").waitFor();
    assert.equal(await button("Delete", last).count(), 0);
    if (process.env.REMOTE_EVIDENCE) await p.screenshot({ path: join(process.env.REMOTE_EVIDENCE, "passkey-last.png") });
    await button("Set password", last).click();
    await button("Cancel", p.getByRole("dialog", { name: "Set a password" })).click();
    update(d => { const m = d.members.find(x => x.id === "account-kim"); m.password = real; m.passkeys = []; });
    await p.reload();
    // Setting up the authenticator app from an old sign-in asks the same way, over its own dialog.
    update(d => { for (const s of Object.values(d.sessions)) if (s.member === "account-kim") s.verifiedAt = Date.now() - 3600_000; });
    await button("Set up", p).click();
    await confirmDialog(p).getByLabel("Password").fill("test-password-1");
    await button("Confirm", confirmDialog(p)).click();
    await p.getByAltText("QR code for your authenticator app").waitFor();
    await p.close();
  }
  // No password, passkey or authenticator app: the typed username is all it takes after a recent sign-in.
  {
    const { p, dialog } = await sessionFor("nia", "Nia Orr", "password", {}, false);
    await button("Delete account", dialog).click();
    await p.waitForURL("**/sign-in**");
    assert.ok(!load().members.some(m => m.id === "account-nia"));
    await p.close();
  }
  assert.deepEqual(errors, []);
  console.log("accounts UI: usernames, deletion, countdown and browser time format verified");
} catch (error) {
  throw new Error(`${page.url()}\n${await page.locator("body").innerText()}`, { cause: error });
} finally {
  await browser.close();
  server.close();
  rmSync(temp, { recursive: true, force: true });
}
