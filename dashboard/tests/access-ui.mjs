// Local dashboard checks with a temporary, offline device. No external mail.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

const temp = mkdtempSync(join(tmpdir(), "remote-ui-"));
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_ORIGIN = "http://localhost:4711";
const { createApp } = await import("../server/app.ts");
const { update, load, memberSession } = await import("../server/store.ts");
const server = createApp().listen(4711, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ headless: true, executablePath: process.env.REMOTE_CHROMIUM });
const page = await browser.newPage({ reducedMotion: "reduce", hasTouch: true });
page.setDefaultTimeout(4500);
const origin = process.env.REMOTE_ORIGIN;
const idOf = username => load().members?.find(m => m.username === username)?.id;
const button = name => page.getByRole("button", { name, exact: true }).first();
/** Row actions live in a menu: open it, then choose Permissions. */
const openPermissions = async person => {
  await page.getByRole("button", { name: `More for ${person}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Permissions", exact: true }).click();
};
const errors = [];
page.on("pageerror", e => errors.push(e.message));
// Console errors and update requests, collected only while the page plays a member.
const shot = async name => {
  await page.waitForTimeout(300);
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, name + ".png") });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
};
try {
  await page.route("**/api/update", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  await page.goto(origin);
  const password = crypto.randomUUID();
  await page.evaluate(async password => fetch("/api/auth/setup/password", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "owner", name: "Owner", password })
  }).then(r => r.status), password);
  update(d => d.devices.push({ id: "a".repeat(32), fingerprint: "local", type: "desktop", name: "Test desktop", ownerId: d.owner.userId ?? d.owner.id, settings: {} }));
  await page.goto(origin + "/devices");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await button("Add device").click();
    const add = page.getByRole("dialog");
    await add.getByRole("link", { name: "Download Remote Connect" }).waitFor();
    await add.getByRole("link", { name: "Pair this computer" }).waitFor();
    const link = await add.getByRole("link", { name: "Pair this computer" }).getAttribute("href");
    assert.match(link, /^remote-host:\/\/pair\?k=RMT1-[A-Za-z0-9_-]+$/);
    assert.equal(await add.getByRole("textbox").count(), 0, "no field to type a code into");
    assert.equal(await add.getByRole("combobox").count(), 0);
    for (const gone of ["My computer is showing a code", "Certificate fingerprint", "Check the computer's code", "Open in Remote Connect"])
      assert.equal(await add.getByText(gone, { exact: false }).count(), 0, gone);
    await shot("add-device-" + width);
    await page.keyboard.press("Escape");
  }
  // A sign-in more than a few minutes old is confirmed in "Confirm it's you" before a code is made. The code then pairs
  // a computer the way Remote Connect does, and the dialog follows it to the end.
  const { redeem } = await import("../server/pair-for-tests.ts");
  update(d => { for (const s of Object.values(d.sessions)) delete s.verifiedAt; });
  await page.setViewportSize({ width: 1280, height: 800 });
  await button("Add device").click();
  const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
  await confirm.getByLabel("Password", { exact: false }).fill(password);
  await shot("add-device-confirm");
  await confirm.getByRole("button", { name: "Confirm" }).click();
  const pairing = page.getByRole("dialog", { name: "Add device" });
  const pairLink = await pairing.getByRole("link", { name: "Pair this computer" }).getAttribute("href");
  const code = new URL(pairLink).searchParams.get("k");
  assert.match(code, /^RMT1-/);
  const enrolled = await redeem(origin.replace("http:", "ws:"), code, { name: "Studio laptop", type: "laptop" });
  assert.equal(enrolled.expiresAt, undefined);
  await pairing.getByText(/^(Device added|Online)$/).waitFor();
  await pairing.getByText("Studio laptop").waitFor();
  await shot("add-device-added");
  const added = load().devices.find(d => d.name === "Studio laptop");
  assert.equal(added?.ownerId, load().owner.userId ?? load().owner.id, "owned by the account that made the code");
  await assert.rejects(redeem(origin.replace("http:", "ws:"), code), { code: 4003 }, "used once");
  await page.keyboard.press("Escape");
  // A device stays until someone chooses an end for it, and then its row says so.
  assert.equal(await page.getByTestId("device-expires").count(), 0);
  update(d => { d.devices.find(x => x.id === added.id).expiresAt = Date.now() + 86_400_000; });
  await page.reload();
  await page.getByTestId("device-expires").filter({ hasText: "Paired until" }).waitFor();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(origin + "/devices/" + "a".repeat(32) + "/settings");
  await button("Edit").click();
  await page.getByRole("dialog", { name: "Edit device" }).getByLabel("Name", { exact: false }).first().waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Edit device" }).waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 390, height: 800 });
  // Alerts wait for Save like every other setting on this page.
  await page.getByRole("switch", { name: /online and offline/i }).click();
  await shot("device-alerts");
  assert.notEqual(load().devices[0].organization?.notify, true, "nothing changes before Save");
  await button("Save changes").click();
  await page.getByText("Settings saved").waitFor();
  assert.equal(load().devices[0].organization.notify, true);
  await page.goto(origin + "/settings/account");
  await page.getByText(/this browser/i).first().waitFor();
  await shot("browser-sessions");
  await page.setViewportSize({ width: 1280, height: 720 });
  let invitationBody;
  page.on("request", r => { if (r.url().endsWith("/api/invitations") && r.method() === "POST") invitationBody = r.postDataJSON(); });
  await page.goto(origin + "/users");
  await button("Invite someone").click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  // With no device chosen the invitation makes an account with no access yet.
  assert.ok(await button("Create invitation").isEnabled());
  const accessSelect = dialog.getByRole("combobox", { name: "Access", exact: false }).first();
  assert.ok((await dialog.locator("label, [id$='-label']").allInnerTexts()).some(text => /^Access/.test(text)));
  assert.match(await accessSelect.innerText(), /^Control/, "invitations start with Control");
  assert.equal(await dialog.getByLabel("Email").count(), 0, "invitations have no email");
  // Role, extra permissions and the end wait under Advanced.
  const ends = dialog.getByRole("combobox", { name: "Access ends" });
  assert.equal(await ends.count(), 0, "Advanced starts closed");
  await button("Advanced").click();
  const labels = await dialog.locator("label, [id$='-label']").allInnerTexts();
  assert.ok(labels.some(text => /^Role/.test(text)), "the Owner chooses a role");
  assert.equal(await dialog.getByRole("checkbox", { name: /added later/ }).count(), 0, "devices are chosen one by one");
  assert.equal(await ends.innerText(), "No end");
  await shot("invite-empty");
  // An end that can't be used stays when Advanced closes, and creating the invitation opens it again.
  await ends.click();
  await page.getByRole("option", { name: "Custom", exact: true }).click();
  await dialog.getByTestId("end-amount").fill("");
  await button("Advanced").click();
  await ends.waitFor({ state: "hidden" });
  await button("Create invitation").click();
  await dialog.getByText("Enter a whole number, 1 or more.").waitFor();
  await dialog.getByRole("combobox", { name: "Unit of time" }).click();
  await page.getByRole("option", { name: "Hours", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["Hours", "Days"], "an invitation counts whole hours");
  await page.keyboard.press("Escape");
  await ends.click();
  await page.getByRole("option", { name: "No end", exact: true }).click();
  await accessSelect.click();
  await page.getByRole("option", { name: "Control", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["Control", "View only"]);
  await shot("invite-access-open");
  await page.getByRole("option", { name: "Control", exact: true }).click();
  assert.equal(await dialog.getByRole("checkbox", { name: "Copy and paste" }).isChecked(), false, "clipboard is opt-in");
  // Remote generates the PIN.
  const devicesButton = dialog.getByRole("button", { name: /^Devices/ });
  assert.match(await devicesButton.innerText(), /No devices/);
  await devicesButton.click();
  const deviceItems = page.getByRole("menuitemcheckbox");
  await deviceItems.first().waitFor();
  assert.deepEqual((await deviceItems.allInnerTexts()).sort(), ["Studio laptop", "Test desktop"]);
  await page.getByRole("menuitemcheckbox", { name: "Test desktop" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Studio laptop" }).click();
  await shot("invite-devices-open");
  await page.keyboard.press("Escape");
  assert.match(await devicesButton.innerText(), /2 devices/);
  assert.ok(await button("Create invitation").isEnabled());
  // The latest poll loses a selection. Preserve it and block creation until the owner reselects or it returns.
  const removed = update(d => d.devices.splice(d.devices.findIndex(x => x.name === "Test desktop"), 1)[0]);
  await dialog.getByText(/A chosen device is no longer available/).first().waitFor({ timeout: 15000 });
  assert.ok(await button("Create invitation").isDisabled());
  update(d => d.devices.unshift(removed));
  await dialog.getByText(/A chosen device is no longer available/).first().waitFor({ state: "hidden", timeout: 15000 });
  assert.match(await devicesButton.innerText(), /2 devices/);
  assert.equal(await dialog.getByLabel("PIN").count(), 0);
  await ends.click();
  await page.getByRole("option", { name: "Custom", exact: true }).click();
  const inviteAmount = dialog.getByTestId("end-amount");
  await inviteAmount.fill("0");
  await dialog.getByText("Enter a whole number, 1 or more.", { exact: true }).waitFor();
  await button("Create invitation").click();
  assert.equal(await page.getByText("Invitation ready", { exact: true }).count(), 0, "an end that can't be used sends nothing");
  await shot("invite-end-error");
  await inviteAmount.fill("2");
  await shot("invite");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("invite-mobile");
  await button("Create invitation").tap();
  await page.getByText("Invitation ready", { exact: true }).waitFor();
  await dialog.getByText("10 minutes", { exact: false }).waitFor();
  await shot("invite-mobile-link-ready");
  const link = await dialog.getByRole("group", { name: "Link" }).locator("code").innerText();
  assert.equal(invitationBody.access, "user");
  assert.equal(invitationBody.hours, 2);
  assert.equal("email" in invitationBody, false);
  assert.equal(invitationBody.pin, undefined);
  const pin = await dialog.getByRole("group", { name: "PIN" }).locator("code").innerText();
  assert.match(pin, /^[0-9A-F]{6}$/);
  assert.equal(new URL(link).search, "");
  assert.deepEqual([...invitationBody.deviceIds].sort(), load().devices.filter(d => ["Test desktop", "Studio laptop"].includes(d.name)).map(d => d.id).sort());
  assert.equal(invitationBody.role, "User");
  assert.equal(await button("Send email").count(), 0, "no email delivery");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  // The recipient has no account: they make one, with a password, and enter the PIN.
  const guest = await browser.newContext({ reducedMotion: "reduce" });
  const recipient = await guest.newPage();
  recipient.setDefaultTimeout(10000);
  await recipient.goto(link);
  await recipient.getByLabel(/^PIN\*?$/).waitFor();
  assert.equal(await recipient.getByLabel("Email").count(), 0, "no email on the invitation page");
  await recipient.getByLabel(/^Name\*?$/).fill("Invited Friend");
  await recipient.getByLabel(/^Username\*?$/).fill("friend");
  await recipient.getByRole("button", { name: "Use a password" }).click();
  await recipient.getByLabel(/^Password\*?$/).fill("a long enough password");
  await recipient.getByLabel(/^Confirm password\*?$/).fill("a long enough password");
  // Three dots like pairing on the computer, all grey until a wrong PIN turns the first one red.
  const dots = recipient.getByRole("status").filter({ hasText: "attempts left" });
  const dotColors = () => dots.locator("span[aria-hidden]").evaluateAll(list => list.map(el => getComputedStyle(el).backgroundColor));
  await dots.getByText("3 of 3 attempts left").waitFor({ state: "attached" });
  const grey = (await dotColors())[0];
  await recipient.getByLabel(/^PIN\*?$/).fill("zzzzzz");
  await recipient.getByRole("button", { name: "Create account" }).click();
  await recipient.getByRole("alert").getByText("That PIN isn't right.").waitFor();
  await dots.getByText("2 of 3 attempts left").waitFor({ state: "attached" });
  const colors = await dotColors();
  assert.equal(colors.length, 3);
  assert.notEqual(colors[0], grey, "the first dot is red after one wrong PIN");
  assert.deepEqual(colors.slice(1), [grey, grey]);
  const sizes = await dots.locator("span[aria-hidden]").evaluateAll(list => list.map(el => [el.offsetWidth, el.offsetHeight]));
  assert.deepEqual(sizes, [[6, 6], [6, 6], [6, 6]], "the same 6px dots as pairing on the computer");
  assert.ok((await dots.boundingBox()).width <= 30);
  await recipient.getByLabel(/^PIN\*?$/).fill(pin);
  await recipient.getByRole("button", { name: "Create account" }).click();
  await recipient.getByRole("heading", { name: "Waiting for approval" }).waitFor();
  const pendingRequests = [];
  recipient.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/")) pendingRequests.push(path);
  });
  await recipient.goto(origin + "/settings");
  await recipient.getByRole("heading", { name: "Waiting for approval" }).waitFor();
  assert.equal(await recipient.getByRole("heading", { name: "Settings", exact: true }).count(), 0, "no settings while waiting");
  assert.equal(await recipient.getByRole("button", { name: "Account menu" }).count(), 0);
  assert.deepEqual(pendingRequests, ["/api/auth/session"]);
  await recipient.getByRole("button", { name: "Sign out" }).click();
  await recipient.waitForURL("**/sign-in?next=%2Fsettings");
  await guest.close();
  const claimed = load().grants.filter(g => g.userId === idOf("friend"));
  assert.equal(claimed.length, 2);
  assert.ok(claimed.every(g => g.pendingApproval && !g.pin));
  assert.equal(load().members.find(m => m.username === "friend").name, "Invited Friend");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await button("Approve").first().waitFor();
    await button("Approve").first().click();
    await page.getByText(/^Invited Friend \(friend\) gets /).waitFor();
    await shot("approval-" + width);
    await page.keyboard.press("Escape");
    await page.getByText("Approve Invited Friend?").waitFor({ state: "hidden" });
    await button("Invite someone").click();
    await dialog.waitFor();
    await shot("invite-start-" + width);
    await dialog.getByRole("combobox", { name: "Access", exact: false }).first().click();
    await page.getByRole("option", { name: "View only", exact: true }).waitFor();
    await shot("invite-select-open-" + width);
    await page.getByRole("option", { name: "View only", exact: true }).click();
    await button("Advanced").click();
    assert.equal(await dialog.getByRole("checkbox", { name: "Terminal" }).isDisabled(), true, "View only has no terminal");
    await dialog.getByRole("combobox", { name: "Access ends" }).click();
    await page.getByRole("option", { name: "In 1 day", exact: true }).click();
    await shot("invite-filled-" + width);
    await button("Create invitation").scrollIntoViewIfNeeded();
    assert.ok(await button("Create invitation").isVisible());
    await button("Create invitation").click();
    await page.getByText("Invitation ready", { exact: true }).waitFor();
    assert.ok(await button("Copy link").isVisible());
    await shot("invite-link-ready-" + width);
    assert.equal(invitationBody.access, "view");
    assert.equal(invitationBody.hours, 24);
    assert.equal(invitationBody.permissions.terminal, false);
    assert.deepEqual(invitationBody.deviceIds, []);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  // The Owner approves the account (here through the data, as the dashboard loop above only opened the dialogs).
  const friendGrant = load().grants.find(g => g.userId === idOf("friend") && g.deviceId === "a".repeat(32));
  update(d => {
    for (const grant of d.grants.filter(g => g.userId === idOf("friend"))) { grant.accepted = true; delete grant.pendingApproval; }
    delete d.members.find(m => m.username === "friend").waiting;
  });
  // Permissions: role, Control or View only, extra permissions one by one, devices and when access ends.
  // A tall window keeps the save toast clear of the second dialog's button.
  await page.setViewportSize({ width: 1280, height: 1200 });
  await page.goto(origin + "/users");
  await openPermissions("Invited Friend");
  const permissionDialog = page.getByRole("dialog", { name: "Permissions for Invited Friend" });
  await permissionDialog.getByRole("combobox", { name: "Role" }).click();
  await page.getByRole("option", { name: "Admin", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["User", "Admin"], "no Temporary User role");
  await page.getByRole("option", { name: "Admin", exact: true }).click();
  // A role never gives devices: they are chosen one by one for an Admin too.
  await permissionDialog.getByRole("checkbox", { name: "Test desktop" }).waitFor();
  assert.equal(await permissionDialog.getByText("every permission on every device", { exact: false }).count(), 0);
  await permissionDialog.getByRole("combobox", { name: "Role" }).click();
  await page.getByRole("option", { name: "User", exact: true }).click();
  await permissionDialog.getByRole("combobox", { name: "Access on these devices" }).click();
  await page.getByRole("option", { name: "Control", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["Control", "View only"]);
  await page.getByRole("option", { name: "View only", exact: true }).click();
  // File transfers, elevated keys and the terminal need Control, so View only doesn't show them at all.
  for (const name of ["Send and receive files", /protected keys/, "Terminal"]) assert.equal(await permissionDialog.getByRole("checkbox", { name }).count(), 0, name + " is hidden for View only");
  await permissionDialog.getByRole("checkbox", { name: "Copy and paste" }).waitFor();
  await permissionDialog.getByRole("combobox", { name: "Access on these devices" }).click();
  await page.getByRole("option", { name: "Control", exact: true }).click();
  assert.equal(await permissionDialog.getByRole("checkbox", { name: /protected keys/ }).count(), 0);
  for (const name of ["Send and receive files", "Terminal"]) await permissionDialog.getByRole("checkbox", { name }).waitFor();
  await permissionDialog.getByRole("checkbox", { name: "Send and receive files" }).click();
  await shot("permissions-dialog");
  await permissionDialog.getByRole("button", { name: "Save permissions" }).click();
  await permissionDialog.waitFor({ state: "hidden" });
  assert.equal(load().members.find(m => m.username === "friend").role ?? "User", "User");
  const editedGrant = load().grants.find(g => g.id === friendGrant.id);
  assert.equal(editedGrant.access, "user");
  assert.equal(editedGrant.permissions.files, true);
  assert.equal(editedGrant.permissions.clipboard, false);
  assert.ok(load().grants.filter(g => g.userId === idOf("friend")).every(g => g.access === "user" && g.permissions.files), "one set for all of a User's grants");
  // A device's own page can give something else on one device. The dialog says so, and any choice then counts as a change.
  const theirs = load().grants.filter(g => g.userId === idOf("friend"));
  if (theirs.length > 1) {
    const before = structuredClone(theirs);
    update(d => { const g = d.grants.find(x => x.id === theirs[1].id); g.access = "view"; g.permissions = { ...g.permissions, files: false, terminal: false }; });
    await page.reload();
    await openPermissions("Invited Friend");
    const access = permissionDialog.getByRole("combobox", { name: "Access on these devices" });
    assert.equal(await access.innerText(), "Different per device");
    assert.equal(await permissionDialog.getByRole("checkbox", { name: "Send and receive files" }).count(), 0, "waits until every device has Control");
    assert.ok(await permissionDialog.getByRole("button", { name: "Save permissions" }).isDisabled());
    await shot("permissions-mixed");
    await access.click();
    await page.getByRole("option", { name: "Control", exact: true }).click();
    assert.equal(await permissionDialog.getByRole("checkbox", { name: "Send and receive files" }).getAttribute("aria-checked"), "mixed");
    await permissionDialog.getByRole("button", { name: "Save permissions" }).click();
    await permissionDialog.waitFor({ state: "hidden" });
    assert.ok(load().grants.filter(g => g.userId === idOf("friend")).every(g => g.access === "user"));
    assert.equal(load().grants.find(g => g.id === theirs[1].id).permissions.files, false, "an untouched permission stays as it is on each device");
    update(d => { for (const g of before) Object.assign(d.grants.find(x => x.id === g.id), g); });
  } else throw new Error("the friend needs two devices here");
  // Any person except the Owner can have an end time. It shows as a countdown.
  // The save toast sits over the lowest options of the next list, so let it go first.
  await page.getByText("Permissions saved", { exact: true }).first().waitFor({ state: "hidden", timeout: 9000 });
  await openPermissions("Invited Friend");
  await permissionDialog.getByRole("combobox", { name: "Access ends" }).click();
  await page.getByRole("option", { name: "Custom", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["No end", "In 1 hour", "In 8 hours", "In 1 day", "In 7 days", "In 30 days", "Custom"], "no Keep option");
  await page.getByRole("option", { name: "Custom", exact: true }).click();
  // Custom shows an amount and a unit to the right of the choice.
  const amount = permissionDialog.getByTestId("end-amount");
  await amount.waitFor();
  const choice = await permissionDialog.getByRole("combobox", { name: "Access ends" }).boundingBox();
  assert.ok((await amount.boundingBox()).x > choice.x + choice.width - 4, "the input is to the right of the choice");
  await amount.fill("0");
  await permissionDialog.getByRole("alert").waitFor();
  await permissionDialog.locator("button:disabled", { hasText: "Save permissions" }).waitFor(); // an empty or zero amount can't be saved
  await amount.fill("1");
  await permissionDialog.getByRole("combobox", { name: "Unit of time" }).click();
  await page.getByRole("option", { name: "Hours", exact: true }).click();
  await permissionDialog.getByRole("button", { name: "Save permissions" }).click();
  await permissionDialog.waitFor({ state: "hidden" });
  const ending = load().members.find(m => m.username === "friend").expiresAt;
  assert.ok(ending > Date.now() + 3_500_000 && ending < Date.now() + 3_700_000);
  // The Users page shows only Owner, Admin, Control or View only, with a small live countdown beside temporary access.
  await page.reload();
  await page.locator("[data-testid=access-pill]:visible").first().waitFor({ timeout: 10000 });
  assert.match(await page.locator("[data-testid=access-pill]:visible").first().innerText(), /^0:(59|58):\d\d$/);
  assert.equal(await page.getByRole("columnheader", { name: "Sign-in methods" }).count(), 0, "no sign-in methods column");
  assert.equal(await page.getByText("Full control", { exact: true }).count() + await page.getByText("Control with elevated keys", { exact: true }).count(), 0);
  await page.locator("[data-testid=access-pill]:visible").first().hover();
  await page.locator("[data-side=top]").getByText(/^(Access ends .*\d{4}|Expires (today|tomorrow|on) .*\d:\d\d)/).first().waitFor();
  // Reopening shows the end as it is now, with no Keep option: Custom and the time that is left.
  await openPermissions("Invited Friend");
  assert.equal(await permissionDialog.getByRole("combobox", { name: "Access ends" }).innerText(), "Custom");
  await permissionDialog.getByRole("button", { name: "Cancel" }).click();
  await permissionDialog.waitFor({ state: "hidden" });
  // The account menu has only Account and Sign out; the page holds the profile and sign-in methods.
  await page.setViewportSize({ width: 1280, height: 800 });
  await button("Account menu").click();
  await page.getByRole("menuitem").first().waitFor();
  assert.deepEqual(await page.getByRole("menuitem").allInnerTexts(), ["Account", "Sign out"]);
  await shot("account-menu");
  await page.getByRole("menuitem", { name: "Account", exact: true }).click();
  await page.getByRole("heading", { name: "Settings", level: 1 }).waitFor();
  await page.getByRole("heading", { name: "Profile" }).waitFor();
  await page.getByRole("heading", { name: "Sign-in methods" }).waitFor();
  await button("Change name").click();
  const profile = page.getByRole("dialog", { name: "Change name" });
  await profile.getByLabel(/^Name\*?$/).fill("Owner Renamed");
  await profile.getByRole("button", { name: "Save" }).click();
  await page.getByText("Name changed").first().waitFor();
  assert.equal(load().owner.name, "Owner Renamed");
  await shot("account-settings");
  await page.goto(origin + "/settings/server", { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "General", exact: true }).waitFor();
  // Diagnostics: one card, what needs attention first, and the log of what the tests did.
  const checks = [
    { id: "disk", title: "Disk space", status: "pass", detail: "182 GB free", log: ["Ask for the free space: 182 GB", "Result: 182 GB free"] },
    { id: "firewall", title: "Windows Firewall", status: "warn", detail: "Your other devices are blocked from port 5173", log: ["$ powershell.exe", "  Exit code 0", "Result: Blocked"] },
    { id: "certificate", title: "HTTPS certificate", status: "fail", detail: "Expired on 1/1/2026", log: ["Read tls/server.crt", "Result: Expired"], fix: { id: "reissue-certificate", label: "Reissue" } },
    { id: "public-url", title: "Public address", status: "skip", detail: "Not used", log: ["Nothing was run", "Result: Not used"] },
  ];
  await page.route("**/api/diagnostics", route => route.fulfill({ json: { generatedAt: new Date().toISOString(), checks } }));
  await button("Run tests").click();
  await page.getByRole("heading", { name: "Needs attention" }).waitFor();
  assert.deepEqual(await page.locator("#main h2").allInnerTexts(), ["Needs attention", "Passed", "Not tested"]);
  assert.equal(await page.getByText("182 GB free").count(), 0, "a passed test has nothing to add");
  for (const width of [1280, 390]) { await page.setViewportSize({ width, height: 800 }); await shot("diagnostics-" + width); }
  await button("Renew").click();
  await page.getByRole("dialog", { name: "Renew the HTTPS certificate?" }).getByRole("button", { name: "Cancel" }).click();
  await button("View log").click();
  const testLog = page.getByRole("dialog", { name: "Test log" });
  assert.deepEqual(await testLog.getByRole("heading", { level: 3 }).allInnerTexts(),
    ["HTTPS certificate Needs attention", "Windows Firewall Needs attention", "Disk space Passed", "Public address Not tested"]);
  await shot("test-log-390");
  await page.setViewportSize({ width: 1280, height: 800 });
  await shot("test-log-1280");
  await page.keyboard.press("Escape");
  await testLog.waitFor({ state: "hidden" });
  await page.unroute("**/api/diagnostics");
  await page.goto(origin + "/settings/server", { waitUntil: "networkidle" });
  await button("Run tests").waitFor();
  assert.equal(await page.getByLabel("Server name", { exact: true }).count(), 0);
  await shot("global-mobile");
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(origin + "/devices/" + "a".repeat(32) + "/settings");
  await page.getByRole("heading", { name: "General", exact: true }).waitFor();
  await shot("device");
  // Update dialog: a newer release the dashboard cannot install is information only.
  const id = "a".repeat(32);
  const newer = { version: "0.2.0", name: "Remote 0.2.0", notes: "## Changes\n- Faster pairing", url: "https://github.com/example/remote/releases/tag/v0.2.0", publishedAt: "2026-12-01T00:00:00Z", verified: true };
  const reply = releases => route => route.fulfill({ json: { current: "0.1.0", channel: "stable", checkedAt: Date.now(), releases, blocked: "Open Remote Server on the server computer and choose Update." } });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    for (const [name, releases] of [["none", []], ["newer", [newer]]]) {
      await page.unroute("**/api/update");
      await page.unroute("**/api/update/check");
      await page.route("**/api/update", reply(releases));
      await page.route("**/api/update/check", reply(releases));
      // The sidebar says when an update is out. Without one, the check is in Settings.
      const trigger = page.getByRole("button", { name: releases.length ? "Update available: 0.2.0" : "Check for updates", exact: true });
      if (releases.length) {
        await page.goto(origin + "/devices");
        // The sidebar is a drawer on narrow screens; its trigger sits in the top bar.
        await page.getByText("Test desktop").first().waitFor();
        if (width < 768) await page.mouse.click(32, 29);
      } else await page.goto(origin + "/settings/server");
      await trigger.click();
      const updates = page.getByRole("dialog");
      await updates.waitFor();
      await updates.getByText("Installed", { exact: true }).waitFor();
      assert.equal(await updates.getByRole("button", { name: "Update", exact: true }).count(), 0, "no install action");
      assert.equal(await updates.getByText("Settings and devices stay").count(), 0);
      await updates.getByText(releases.length ? "Open Remote Server on the server computer and choose Update." : "Remote is up to date.", { exact: true }).waitFor();
      assert.equal(await updates.getByRole("button", { name: "Check again" }).count(), 1 - releases.length);
      assert.equal(await updates.getByRole("link", { name: "View on GitHub" }).count(), releases.length);
      await shot(`update-${name}-${width}`);
      await page.keyboard.press("Escape");
      await updates.waitFor({ state: "hidden" });
    }
    // Features Remote lacks stay disabled and explain themselves on hover and focus.
    await page.goto(origin + "/devices/" + id);
    await button("More actions for Test desktop").click();
    // Files and Terminal are tabs on this page, so its menu leaves them out.
    await page.getByRole("menuitem").first().waitFor();
    assert.equal(await page.getByRole("menuitem", { name: /^(Files|Terminal)$/ }).count(), 0);
    await shot("device-menu-" + width);
    await page.keyboard.press("Escape");
  }
  // Device-wide settings belong to the owner, including when a member can use Full Access mode.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + "/devices/" + id);
  await page.getByRole("heading", { name: "Test desktop" }).waitFor();
  await shot("device-owner");
  // Device tabs sit between Overview and Settings.
  // The computer is offline, so the dashboard cannot tell whether it allows a terminal and keeps the tab.
  await page.getByRole("tab", { name: "Settings" }).waitFor();
  await page.waitForTimeout(800);
  assert.deepEqual(await page.getByRole("tab").allTextContents(), ["Overview", "Files", "Terminal", "Settings"]);
  assert.equal(await page.getByRole("heading", { name: "Details", exact: true }).count(), 0);
  await page.getByRole("tab", { name: "Files" }).click();
  await page.getByText("Turn this device on and start Remote Connect on it.", { exact: true }).waitFor();
  await page.goto(origin + "/devices/" + id + "/terminal");
  await page.getByText("Turn this device on and start Remote Connect on it.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected"), "true", "the page you are on keeps its tab");
  // The account tab shows every option, with no Advanced section and no single sign-on.
  await page.goto(origin + "/account");
  await page.getByRole("heading", { name: "Sign-in methods" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Advanced" }).count(), 0, "account has no Advanced section");
  assert.equal(await page.getByText(/single sign-on/i).count(), 0);
  await page.getByText("Authenticator app", { exact: true }).waitFor();
  await page.goto(origin + "/devices/" + id);
  update(d => {
    const grant = d.grants.find(g => g.id === editedGrant.id);
    grant.accepted = true;
    delete grant.pendingApproval;
    grant.expiresAt = Date.now() + 120_000;
  });
  const member = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 390, height: 844 }, hasTouch: true });
  member.setDefaultTimeout(8000);
  member.on("pageerror", error => errors.push(error.message));
  // __Host- cookies cannot be added over http. Let the page receive it from a response, as the other UI tests do.
  const friendToken = memberSession(idOf("friend"));
  await member.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${friendToken}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await member.goto(`${origin}/test-cookie`);
  let memberUpdateCalls = 0;
  await member.route("**/api/update", route => { memberUpdateCalls++; return route.fulfill({ json: { current: "0.1.0", releases: [] } }); });
  await member.goto(origin + "/devices/" + id + "/files");
  await member.getByRole("heading", { name: "Test desktop" }).waitFor();
  // Control with file transfer: the Files tab is there; the terminal and settings tabs are not.
  assert.deepEqual(await member.getByRole("tab").allTextContents(), ["Overview", "Files"]);
  assert.equal(await member.getByRole("button", { name: "Edit Test desktop" }).count(), 0);
  // Without the file-transfer permission the Files tab is gone and the page falls back to the overview.
  update(d => { for (const g of d.grants.filter(g => g.userId === idOf("friend"))) g.permissions.files = false; });
  await member.reload();
  await member.getByRole("heading", { name: "Test desktop" }).waitFor();
  assert.equal(await member.getByRole("tab").count(), 0, "one view needs no tabs");
  assert.equal(await member.evaluate(id => fetch("/api/devices/" + id + "/files/list").then(r => r.status).catch(() => 0), id) >= 400, true);
  // Device settings belong to the people who manage it: the address shows the overview.
  await member.goto(origin + "/devices/" + id + "/settings");
  await member.getByRole("heading", { name: "Test desktop" }).waitFor();
  assert.equal(await member.getByRole("switch").count(), 0, "no settings, only the overview");
  assert.equal(await member.getByRole("heading", { name: "People with access" }).count(), 0);
  assert.equal(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await member.goto(origin + "/settings");
  await member.getByRole("tab", { name: "Preferences", exact: true }).waitFor();
  // Server settings are for Admins and the Owner: a User doesn't see them, and the server doesn't send them.
  assert.equal(await member.getByLabel("End idle sessions after", { exact: true }).count(), 0);
  assert.equal(await member.getByRole("tab", { name: "Server", exact: true }).count(), 0);
  assert.equal(await member.evaluate(() => fetch("/api/dashboard").then(r => r.json()).then(j => "server" in j)), false);
  assert.equal(await member.evaluate(() => fetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" }).then(r => r.status)) >= 400, true);
  assert.equal(await member.getByRole("button", { name: "Transfer ownership" }).count(), 0, "only the Owner can transfer ownership");
  const theme = member.getByRole("combobox", { name: "Theme" });
  await theme.tap();
  await member.getByRole("option", { name: "Light", exact: true }).tap();
  assert.equal(await member.getByRole("switch", { name: "Show available updates", exact: true }).count(), 0, "a User has no update setting");
  await member.getByRole("button", { name: "Save changes" }).tap();
  await member.waitForFunction(() => document.documentElement.dataset.mode === "light");
  // Update checks are for the Owner and Admins: a User's page never asks, and shows no update button.
  await member.waitForTimeout(500);
  assert.equal(memberUpdateCalls, 0);
  assert.equal(await member.getByRole("button", { name: /^(Check for updates|Update available|Couldn't check for updates)/ }).count(), 0);
  await member.unroute("**/api/update");
  assert.equal(await member.evaluate(() => fetch("/api/update").then(r => r.status)), 404, "the server refuses a User");
  assert.deepEqual(load().members.find(m => m.username === "friend").preferences, {
    theme: "light",
  });
  assert.equal(load().ownerPreferences, undefined);
  await member.goto(origin + "/users");
  await member.getByRole("heading", { name: "Users" }).waitFor();
  assert.equal(await member.getByRole("button", { name: /Permissions for/ }).count(), 0);
  assert.equal(await member.getByRole("button", { name: /^More for/ }).count(), 0, "a User has no row actions");
  await member.goto(origin + "/account");
  await member.getByRole("heading", { name: "Sign-in methods" }).waitFor();
  assert.ok(await member.getByRole("button", { name: "Set up", exact: true }).isEnabled());

  // Use Chromium's virtual authenticators to register and sign in with both kinds of credential.
  const cdp = await member.context().newCDPSession(member);
  await cdp.send("WebAuthn.enable");
  for (const [kind, transport, action, title] of [
    ["passkey", "internal", "Add passkey", "Add a passkey"],
    ["key", "usb", "Add key", "Add a security key"],
  ]) {
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
    } });
    await member.getByRole("button", { name: action, exact: true }).click();
    const enrollment = member.getByRole("dialog", { name: title });
    await enrollment.getByRole("textbox").fill("Test " + kind);
    await enrollment.getByRole("button", { name: "Continue" }).click();
    await enrollment.waitFor({ state: "hidden" });
    await member.getByText("Test " + kind, { exact: true }).waitFor();
    assert.equal(load().passkeys.length, 0, "the owner does not gain the member credential");
    await member.evaluate(() => fetch("/api/auth/logout", { method: "POST" }));
    await member.goto(origin + "/sign-in");
    await member.getByLabel("Username").fill("friend");
    await member.getByRole("button", { name: kind === "key" ? "Use a security key" : "Continue with passkey" }).click();
    await member.waitForURL("**/devices");
    assert.ok(load().members.find(m => m.username === "friend").passkeys.find(p => p.name === "Test " + kind).lastUsedAt);
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    await member.goto(origin + "/account");
  }
  await member.context().close();
  // Someone who signed up and is not approved yet sees only a waiting screen with Sign out, and the server turns every call away.
  update(d => { d.grants.push({ id: "waiting-grant", userId: "waiting", deviceId: id, access: "view", expiresAt: null, inviteUntil: Date.now() + 3_600_000, pendingApproval: true }); });
  update(d => { (d.members ??= []).push({ id: "waiting", username: "waiting", name: "Waiting", createdAt: new Date().toISOString(), waiting: true }); });
  const waitingToken = memberSession("waiting");
  const waiting = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 390, height: 844 } });
  waiting.setDefaultTimeout(8000);
  await waiting.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${waitingToken}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await waiting.goto(`${origin}/test-cookie`);
  for (const path of ["/devices", "/devices/" + id + "/files", "/settings", "/users"]) {
    await waiting.goto(origin + path);
    await waiting.getByRole("heading", { name: "Waiting for approval" }).waitFor();
    assert.equal(await waiting.getByRole("link", { name: "Devices" }).count() + await waiting.getByRole("navigation").count(), 0, "no dashboard around the waiting screen");
  }
  assert.equal(await waiting.evaluate(() => fetch("/api/dashboard").then(r => r.status)), 403);
  assert.equal(await waiting.evaluate(() => fetch("/api/auth/session").then(r => r.status)), 200);
  await waiting.getByRole("button", { name: "Sign out", exact: true }).click();
  await waiting.waitForURL("**/sign-in**");
  assert.equal(await waiting.evaluate(() => fetch("/api/auth/session").then(r => r.json()).then(s => s.me)), null);
  await waiting.close();
  assert.deepEqual(errors, []);
  console.log("Two step invite, access select, access end, copied invitation, keyboard dismissal, mobile and desktop settings passed");
} catch (e) {
  console.error(errors, (await page.locator("body").innerText()).replace(/#[\w-]{30,}/g, "#?").slice(-800));
  throw e;
} finally {
  await browser.close();
  server.close();
  rmSync(temp, { recursive: true, force: true });
}
