// Build the dashboard first. The file manager on the device's Files tab against the real server and a loopback mock
// host that keeps a folder in memory; no real folders are read or written. Headless Chromium (REMOTE_CHROMIUM).
// REMOTE_EVIDENCE=<dir> saves screenshots.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";

const temp = mkdtempSync(join(tmpdir(), "remote-files-ui-"));
const port = Number(process.env.REMOTE_TEST_FILES_UI_PORT ?? 52824);
const origin = `http://localhost:${port}`;
process.env.REMOTE_ORIGIN = origin;
process.env.REMOTE_AUTH_FILE = join(temp, "auth.json");
process.env.REMOTE_DATA_DIR = temp;
const { createApp } = await import("../server/app.ts");
const { createSession, hashToken, load, memberSession, update } = await import("../server/store.ts");
const id = "d".repeat(32);
const name = "Studio PC";
const credential = randomBytes(32).toString("base64url");
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id, name, type: "desktop", credentialHash: hashToken(credential), ownerId: "owner", settings: {} });
  d.members = [{ id: "member", username: "member", name: "Member", createdAt: new Date().toISOString() }];
  d.grants.push({ id: "member", deviceId: id, userId: "member", access: "full", accepted: true, expiresAt: null, inviteUntil: 0 });
});
const ownerToken = createSession(load().revision);
const memberToken = memberSession("member");
const server = createApp().listen(port, "127.0.0.1");
const sha = data => createHash("sha256").update(data).digest("hex");

/** The mock computer's Documents folder: name to contents, with one subfolder. */
const documents = new Map([["notes.txt", Buffer.from("notes from the computer\n".repeat(4000))]]);
const reports = new Map();
/** Every file manager message the mock host received, in order. */
const received = [];
let browser, host;
/** The upload or download in progress on the host side. */
let job;
/** While set, the host takes uploaded data but does not acknowledge it, so a transfer stays in progress. */
let holdAcks = false;

function answer(sid, msg) {
  host.send(JSON.stringify({ op: "files", id: sid, msg }));
}

function folderOf(path) {
  if (path.length === 0) return documents;
  if (path.length === 1 && path[0] === "Reports") return reports;
}

function onHost(raw, binary) {
  if (binary) {
    // [session 16][0x12][xid 8][data]
    const data = raw.subarray(25);
    if (!job?.up) return;
    job.parts.push(data);
    job.got += data.length;
    if (!holdAcks) answer(job.sid, { t: "ack", xid: job.xid, bytes: job.got });
    return;
  }
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m.op?.startsWith("files")) return;
  received.push(m);
  if (m.op === "files-open") return host.send(JSON.stringify({ op: "files-opened", id: m.id, roots: [{ id: "documents", name: "Documents" }] }));
  if (m.op !== "files") return;
  const sid = m.id;
  const msg = m.msg;
  if (msg.t === "list" && msg.path[0] === "Locked") return answer(sid, { t: "error", rid: msg.rid, reason: "denied" });
  const folder = folderOf(msg.path ?? []);
  switch (msg.t) {
    case "list": {
      const entries = [...(msg.path.length === 0 ? [{ name: "Reports", dir: true, size: 0, modified: Date.UTC(2026, 0, 2) }, { name: "Locked", dir: true, size: 0, modified: Date.UTC(2026, 0, 3) }] : []),
        ...[...folder.entries()].map(([n, data]) => ({ name: n, dir: false, size: data.length, modified: Date.UTC(2026, 11, 1) }))];
      return answer(sid, { t: "listing", rid: msg.rid, root: msg.root, path: msg.path, entries, truncated: false });
    }
    case "put":
      if (folder.has(msg.name) && msg.conflict === "fail") return answer(sid, { t: "error", xid: msg.xid, reason: "exists" });
      job = { sid, up: true, xid: msg.xid, name: msg.name, folder, conflict: msg.conflict, size: msg.size, got: 0, parts: [] };
      return answer(sid, { t: "accept", xid: msg.xid });
    case "done": {
      const data = Buffer.concat(job.parts);
      if (msg.sha256 && msg.sha256 !== sha(data)) return answer(sid, { t: "cancel", xid: msg.xid, reason: "checksum" });
      let saved = job.name;
      if (job.conflict === "rename") for (let n = 1; job.folder.has(saved); n++) saved = job.name.replace(/(\.[^.]*)?$/, ` (${n})$1`);
      job.folder.set(saved, data);
      job = undefined;
      return answer(sid, { t: "complete", xid: msg.xid, name: saved });
    }
    case "get": {
      const data = folder.get(msg.name);
      job = { sid, up: false, xid: msg.xid, data };
      return answer(sid, { t: "offer", xid: msg.xid, name: msg.name, size: data.length });
    }
    case "accept": {
      // The whole file fits the window here: send every chunk, then the hash.
      const prefix = Buffer.concat([Buffer.from(sid, "hex"), Buffer.from([0x13]), Buffer.from(msg.xid, "hex")]);
      for (let at = 0; at < job.data.length; at += 32 * 1024) host.send(Buffer.concat([prefix, job.data.subarray(at, at + 32 * 1024)]));
      return answer(sid, { t: "done", xid: msg.xid, sha256: sha(job.data) });
    }
    case "mkdir":
      return answer(sid, { t: "ok", rid: msg.rid });
    case "rename":
      if (folder.has(msg.to)) return answer(sid, { t: "error", rid: msg.rid, reason: "exists" });
      folder.set(msg.to, folder.get(msg.name));
      folder.delete(msg.name);
      return answer(sid, { t: "ok", rid: msg.rid });
  }
}

async function pageFor(width, token, extra = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", acceptDownloads: true, ...extra });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  await page.route(`${origin}/test-cookie`, route => route.fulfill({ body: "", headers: {
    "Set-Cookie": `__Host-remote_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } }));
  await page.goto(`${origin}/test-cookie`);
  await page.route("**/api/update**", route => route.fulfill({ json: { current: "0.1.0", releases: [] } }));
  return page;
}

async function capture(page, label) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scrolling");
  if (process.env.REMOTE_EVIDENCE) await page.screenshot({ path: join(process.env.REMOTE_EVIDENCE, label + ".png"), animations: "disabled" });
}

async function owner() {
  const page = await pageFor(1280, ownerToken);
  await page.goto(`${origin}/devices/${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  await page.waitForURL(`${origin}/devices/${id}/files`);
  const list = page.getByLabel(`Contents of ${name}`);
  await capture(page, "files-places");
  await list.getByRole("button", { name: "Documents", exact: true }).click();
  const documentsList = page.getByLabel("Contents of Documents");
  await documentsList.getByText("notes.txt").waitFor();
  await documentsList.getByRole("row", { name: /Reports/ }).waitFor();
  await capture(page, "files-documents");

  // The path bar and the filter sit on one row at the same height, and the filter is not the shorter of the two.
  const bar = await page.getByRole("navigation", { name: "Folder path" }).boundingBox();
  const box = await page.getByRole("textbox", { name: "Filter this folder" }).boundingBox();
  assert.ok(Math.abs(bar.height - box.height) <= 1, `path bar and filter share a height (${bar.height} and ${box.height})`);
  assert.ok(Math.abs(bar.y - box.y) <= 1, "path bar and filter share a row");
  assert.ok(box.width >= 200, `the filter is wide enough to type in (${box.width})`);

  // One click only selects. A folder opens on double click, a click on the name never opens it.
  await documentsList.getByRole("row", { name: /Reports/ }).click();
  assert.equal(await documentsList.getByRole("row", { name: /Reports/ }).getAttribute("aria-selected"), "true");
  await page.getByText("Reports selected").waitFor();
  assert.equal(await page.getByLabel("Contents of Documents\\Reports").count(), 0, "a single click does not open the folder");
  await documentsList.getByRole("row", { name: /notes\.txt/ }).click();
  await page.getByText("notes.txt selected, 94 KB").waitFor();
  assert.equal(received.filter(m => m.msg?.t === "get").length, 0, "a single click on a file downloads nothing");

  // Upload with the button and the file picker.
  const first = Buffer.from("first upload\n".repeat(10000));
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload" }).click();
  await (await chooser).setFiles({ name: "plan.txt", mimeType: "text/plain", buffer: first });
  await documentsList.getByText("plan.txt").waitFor();
  assert.equal(await documentsList.getByRole("row", { name: /plan\.txt/ }).getAttribute("aria-selected"), "true", "the uploaded file is selected");
  assert.deepEqual(documents.get("plan.txt"), first, "the computer has every byte");
  const put = received.find(m => m.msg?.t === "put");
  assert.equal(put.msg.conflict, "fail", "never overwrites unless asked");
  const done = received.find(m => m.msg?.t === "done");
  assert.equal(done.msg.sha256, sha(first), "the page sends the file's hash");

  // Drop the same name again: the page asks, and keeping both is an explicit choice.
  await documentsList.evaluate(el => {
    const data = new DataTransfer();
    data.items.add(new File(["second version"], "plan.txt", { type: "text/plain" }));
    for (const type of ["dragover", "drop"]) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
  });
  const conflict = page.getByRole("dialog", { name: "plan.txt is already in Documents" });
  await conflict.waitFor();
  await capture(page, "files-conflict");
  await conflict.getByRole("button", { name: "Keep both" }).click();
  await documentsList.getByText("plan (1).txt").waitFor();
  assert.equal(documents.get("plan (1).txt").toString(), "second version");
  assert.deepEqual(documents.get("plan.txt"), first, "the original is untouched");
  assert.equal(received.filter(m => m.msg?.t === "put").at(-1).msg.conflict, "rename");

  // Right-click a file to download it to this device.
  await documentsList.getByRole("row", { name: /notes\.txt/ }).click({ button: "right" });
  assert.equal(await page.getByRole("menuitem", { name: "Copy path" }).count(), 0, "there is no Copy path action");
  assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["Download", "Rename"]);
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "notes.txt");
  assert.deepEqual(readFileSync(await file.path()), documents.get("notes.txt"));
  assert.equal(received.filter(m => m.msg?.t === "complete").length, 1, "the page confirmed the download");

  // The row's menu button opens the same menu from the keyboard.
  await documentsList.getByRole("button", { name: "Actions for plan.txt" }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename plan.txt" });
  await rename.getByLabel("Name").fill("bad:name.txt");
  await rename.getByRole("button", { name: "Rename" }).click();
  await rename.getByText("Use a name Windows allows").waitFor();
  assert.equal(received.filter(m => m.msg?.t === "rename").length, 0, "an invalid name never leaves the page");
  await rename.getByLabel("Name").fill("plan-final.txt");
  await rename.getByRole("button", { name: "Rename" }).click();
  await documentsList.getByText("plan-final.txt").waitFor();
  await capture(page, "files-renamed");

  // Into a folder, and back with the folder path.
  await documentsList.getByRole("row", { name: /Reports/ }).dblclick();
  const reportsList = page.getByLabel("Contents of Documents\\Reports");
  await reportsList.getByText("This folder is empty").waitFor();
  await reportsList.getByRole("button", { name: "Upload files" }).waitFor();
  assert.equal(await page.getByRole("button", { name: /^Upload/ }).count(), 1, "one upload action in an empty folder");
  assert.equal(await page.getByRole("textbox", { name: "Filter this folder" }).isDisabled(), true, "nothing to filter in an empty folder");
  await page.getByRole("navigation", { name: "Folder path" }).getByRole("button", { name: "Documents", exact: true }).click();
  await documentsList.getByText("plan-final.txt").waitFor();

  // A transfer in progress: per-file progress, a queued file that can be removed, and cancel.
  holdAcks = true;
  const chooser2 = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload" }).click();
  await (await chooser2).setFiles([
    { name: "big.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(6 * 1024 * 1024, 7) },
    { name: "after.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(1024, 1) },
  ]);
  const live = page.getByRole("region", { name: "Transfers" });
  await live.getByRole("progressbar", { name: "Uploading big.bin" }).waitFor();
  await live.getByRole("button", { name: "Remove after.bin from the queue" }).waitFor();
  await capture(page, "files-progress");
  await live.getByRole("button", { name: "Remove after.bin from the queue" }).click();
  await live.getByRole("button", { name: "Cancel", exact: true }).click();
  await live.getByText("Cancelled").waitFor();
  assert.equal(await live.getByText("after.bin").count(), 0, "a removed file never uploads");
  await capture(page, "files-cancelled");
  holdAcks = false;
  job = undefined;

  // The transfers panel keeps each finished file with its result.
  const transfers = page.getByRole("region", { name: "Transfers" });
  await transfers.getByText("Uploaded", { exact: false }).first().waitFor();
  assert.ok(await transfers.getByText("Downloaded").count() >= 1, "the download is listed as done");
  await capture(page, "files-transfers");
  await transfers.getByRole("button", { name: "Clear finished" }).click();
  assert.equal(await transfers.count(), 0, "clearing finished transfers closes the panel");

  // Sorting: folders stay first; a header click flips the order.
  const names = async () => (await documentsList.getByRole("row").allInnerTexts()).slice(1).map(t => t.split("\n")[0]);
  assert.equal((await names())[0], "Locked");
  await documentsList.getByRole("button", { name: "Size" }).click();
  assert.deepEqual((await names()).slice(0, 2), ["Locked", "Reports"], "folders stay first");
  assert.equal(await documentsList.getByRole("columnheader", { name: "Size" }).getAttribute("aria-sort"), "descending");
  await documentsList.getByRole("button", { name: "Name" }).click();

  // Filter the folder, then clear it.
  await page.getByRole("textbox", { name: "Filter this folder" }).fill("final");
  await documentsList.getByText("plan-final.txt").waitFor();
  assert.equal(await documentsList.getByText("notes.txt").count(), 0);
  await capture(page, "files-filtered");
  await page.getByRole("textbox", { name: "Filter this folder" }).fill("zzz");
  await documentsList.getByText("Nothing here matches").waitFor();
  await documentsList.getByRole("button", { name: "Clear filter" }).click();
  await documentsList.getByText("notes.txt").waitFor();

  // Keyboard: arrows move the selection and Enter opens a folder. Up, Back and Forward move through the history.
  await documentsList.getByRole("row", { name: /Locked/ }).focus();
  // Typing letters jumps to the item that starts with them.
  await page.keyboard.type("no");
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.name), "notes.txt");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.name), "Reports");
  await page.keyboard.press("Enter");
  await page.getByLabel("Contents of Documents\\Reports").getByText("This folder is empty").waitFor();
  const currentFolder = page.getByRole("navigation", { name: "Folder path" }).locator('[aria-current="location"]');
  assert.equal(await currentFolder.evaluate(el => el.clientWidth >= el.scrollWidth &&
    el.getBoundingClientRect().right <= el.closest("nav").getBoundingClientRect().right), true, "the current folder stays visible on a narrow screen");
  await page.getByRole("button", { name: "Up one level" }).click();
  await documentsList.getByText("notes.txt").waitFor();
  // The filter is one shortcut away from the list, and its first arrow press goes back to the rows.
  await documentsList.getByRole("row", { name: /notes\.txt/ }).focus();
  await page.keyboard.press("Control+f");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Filter this folder");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TR");
  await page.keyboard.press("Alt+ArrowUp");
  await page.getByLabel(`Contents of ${name}`).waitFor();
  await page.getByRole("button", { name: "Back" }).click();
  await documentsList.getByText("notes.txt").waitFor();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByLabel("Contents of Documents\\Reports").waitFor();
  await page.getByRole("button", { name: "Forward" }).click();
  await documentsList.getByText("notes.txt").waitFor();

  // A folder the account can not open shows the reason in the list, with no toast.
  await documentsList.getByRole("row", { name: /Locked/ }).dblclick();
  const locked = page.getByLabel("Contents of Documents\\Locked");
  await locked.getByText("Can't open this folder").waitFor();
  await locked.getByRole("button", { name: "Try again" }).waitFor();
  await capture(page, "files-denied");
  await page.getByRole("button", { name: "Up one level" }).click();
  await documentsList.getByText("notes.txt").waitFor();

  const history = await (await fetch(`${origin}/api/dashboard`, { headers: { cookie: `__Host-remote_session=${ownerToken}` } })).json();
  const recorded = history.events.filter(e => e.tag === "Files").map(e => e.text);
  for (const text of ["File manager opened", "Downloaded Documents\\notes.txt, 94 KB", "Renamed Documents\\plan.txt to plan-final.txt"])
    assert.ok(recorded.includes(text), `recorded: ${text}`);
  assert.deepEqual(page.errors, []);
  await page.close();
}

async function narrow() {
  const page = await pageFor(390, ownerToken, { hasTouch: true, isMobile: true });
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByLabel(`Contents of ${name}`).getByRole("button", { name: "Documents", exact: true }).click();
  await page.getByLabel("Contents of Documents").getByText("notes.txt").waitFor();
  await capture(page, "files-narrow");
  await page.getByLabel("Contents of Documents").getByRole("row", { name: /Reports/ }).click();
  await page.getByLabel("Contents of Documents\\Reports").getByText("This folder is empty").waitFor();
  await capture(page, "files-narrow-folder");
  await page.close();
}

async function wide() {
  const page = await pageFor(1920, ownerToken);
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByLabel(`Contents of ${name}`).getByRole("button", { name: "Documents", exact: true }).click();
  const list = page.getByLabel("Contents of Documents");
  await list.getByText("notes.txt").waitFor();
  await list.getByRole("row", { name: /notes\.txt/ }).click();
  await capture(page, "files-wide");
  await page.close();
}

async function member() {
  // A User without the file-transfer permission has no Files tab: the page falls back to the overview, the server
  // refuses the ticket, and nothing reaches the computer. File transfer needs Control: a View Only account has no Files tab
  // even when the permission is stored, and with Control and the permission the tab is there.
  // Pages closed earlier tell the computer to close their file sessions a moment later. Count only after those arrive.
  const count = op => received.filter(m => m.op === op).length;
  for (let tries = 0; count("files-close") < count("files-open") && tries < 500; tries++) await new Promise(r => setTimeout(r, 20));
  assert.equal(count("files-close"), count("files-open"), "every earlier file session closed");
  const before = received.length;
  const page = await pageFor(1280, memberToken);
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByRole("heading", { name: name }).waitFor();
  await page.getByText(/^(Online|In use|Stopped|Offline)$/).first().waitFor();
  assert.equal(await page.getByRole("tab").count(), 0, "with only the overview there are no tabs");
  await capture(page, "files-member-refused");
  assert.equal(received.length, before);
  update(d => { d.grants.find(g => g.id === "member").permissions = { files: true }; d.grants.find(g => g.id === "member").access = "view"; });
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByRole("heading", { name: name }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Files" }).count(), 0, "View Only never has file transfer");
  assert.equal(received.length, before);
  update(d => { d.grants.find(g => g.id === "member").access = "user"; });
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByRole("tab", { name: "Files" }).waitFor();
  assert.deepEqual(await page.getByRole("tab").allTextContents(), ["Overview", "Files"]);
  await page.close();
}

async function switchedOff() {
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], files: { read: false, write: false } }));
  const page = await pageFor(1280, ownerToken);
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByText("Turn on Send and receive files in Remote Connect on this device.").waitFor();
  await capture(page, "files-switched-off");
  await page.close();
}

async function recoverAfterDisconnect() {
  const page = await pageFor(1280, ownerToken);
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByRole("button", { name: "Documents", exact: true }).click();
  const list = page.getByLabel("Contents of Documents");
  await list.getByText("notes.txt").waitFor();
  const upload = async () => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("existing name") });
  };
  await upload();
  const conflict = page.getByRole("dialog", { name: "notes.txt is already in Documents" });
  await conflict.waitFor();
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], files: { read: false, write: false } }));
  await page.getByText("Turn on Send and receive files in Remote Connect on this device.").waitFor();
  await conflict.waitFor({ state: "hidden" });

  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], files: { read: true, write: true } }));
  let tickets = 0;
  page.on("request", r => { if (r.method() === "POST" && r.url() === `${origin}/api/devices/${id}/files`) tickets++; });
  await page.getByRole("button", { name: "Reopen" }).click();
  await list.getByText("notes.txt").waitFor();
  assert.equal(tickets, 1, "reopening asks for just one ticket");
  await upload();
  await conflict.waitFor();
  await conflict.getByRole("button", { name: "Skip" }).click();
  await page.close();
}

async function writeOnly() {
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], files: { read: false, write: true } }));
  const page = await pageFor(1280, ownerToken);
  await page.goto(`${origin}/devices/${id}/files`);
  await page.getByRole("button", { name: "Documents", exact: true }).click();
  await page.getByText(/^Browsing is turned off on /).waitFor();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  const data = Buffer.from("write-only upload");
  await (await chooser).setFiles({ name: "write-only.txt", mimeType: "text/plain", buffer: data });
  await page.getByText(/^Uploaded,/).waitFor();
  assert.deepEqual(documents.get("write-only.txt"), data);
  await page.close();
}

try {
  await once(server, "listening");
  host = new WebSocket(origin.replace("http:", "ws:") + "/api/host", { headers: { authorization: `Bearer ${credential}`, "x-remote-device": id } });
  host.on("message", onHost);
  await once(host, "message", { signal: AbortSignal.timeout(5000) });
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], files: { read: true, write: true } }));
  browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
  await owner();
  await narrow();
  await wide();
  await member();
  await recoverAfterDisconnect();
  await writeOnly();
  await switchedOff();
  console.log("File manager UI verified with a mock host.");
} finally {
  await browser?.close();
  host?.terminate();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
