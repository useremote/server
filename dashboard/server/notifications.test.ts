// The notification center: who is told, one answer for everyone, no duplicates, read state and the pushed stream.
// The host here is simulated: a WebSocket that speaks the bridge protocol, with no engine behind it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import type { Grant } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-notifications-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_TEST_HEARTBEAT_MS: "100000",
  REMOTE_TEST_PRESENCE_GRACE_MS: "600" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { noted, notify } = await import("./notifications.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const cookie = (token: string) => "__Host-remote_session=" + token;
const owner = cookie(createSession(load().revision));

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const fresh = () => update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
const api = (path: string, method = "GET", body?: object, as = owner) =>
  (method !== "GET" && fresh(), fetch(base + path, { method, headers: { origin, cookie: as, "content-type": "application/json" }, body: body && JSON.stringify(body) }));
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Every message a socket gets: JSON objects by key, binary records as they came. */
function recorder(socket: WebSocket) {
  const json: Record<string, unknown>[] = [];
  const binary: Buffer[] = [];
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) binary.push(data);
    else try { json.push(JSON.parse(data.toString())); } catch { /* not ours */ }
  });
  const take = async (match: (m: Record<string, unknown>) => boolean, ms = 6000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const i = json.findIndex(match);
      if (i >= 0) return json.splice(i, 1)[0]!;
      await wait(10);
    }
    throw new Error("No matching message");
  };
  return { json, binary, take, op: (op: string) => take(m => m.op === op) };
}

async function pair(name: string) {
  fresh();
  const { deviceId, credential } = await pairDevice(base, origin, owner, name);
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
  const log = recorder(host);
  await log.op("paired");
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, files: { restricted: true }, uptime: 1, monitors: [] }));
  await wait(25);
  return { host, id: deviceId as string, credential: credential as string, ...log };
}

function member(username: string, deviceId: string, access: "full" | "user" | "view") {
  update(d => {
    d.grants.push({ id: "g-" + username + deviceId, userId: username, deviceId, access, expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true } as Grant);
    if (!d.members?.some(m => m.username === username)) (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString() });
  });
  return cookie(memberSession(username));
}
const makeAdmin = async (username: string) => assert.equal((await api("/api/users/" + username + "/permissions", "PUT", { role: "Admin", grants: [] })).status, 204);

/** Opens a stream; resolves with the socket, its first message (or close code) and a recorder of the rest. */
async function connect(id: string, as: string, mode?: string, replaceSession?: string) {
  const viewer = new WebSocket(ws + "/api/stream/" + id, { headers: { origin, cookie: as } });
  await once(viewer, "open");
  let code: number | undefined, reason = "";
  const log = recorder(viewer);
  const first = new Promise<Record<string, unknown> | undefined>(resolve => {
    viewer.once("message", () => resolve(log.json.shift()));
    viewer.once("close", (c: number, r: Buffer) => { code = c; reason = r.toString(); resolve(undefined); });
  });
  viewer.send(JSON.stringify({ access: mode, replaceSession }));
  const intro = await first;
  return { viewer, first: intro, get code() { return code; }, get reason() { return reason; }, ...log };
}
type Feed = { items: { id: string; kind: string; title: string; state: string; ref?: string; deviceId?: string; read: boolean; createdAt: number; body?: string; by?: string; key?: string }[]; unread: number };
const feed = async (as = owner) => (await (await api("/api/notifications", "GET", undefined, as)).json()) as Feed;

test("approval requests reach only those who may approve, and one answer resolves them for everyone", { timeout: 15000 }, async () => {
  const device = await pair("Noted");
  const asker = member("n-asker", device.id, "user"), bystander = member("n-bystander", device.id, "user");
  const admin = member("n-admin", device.id, "user");
  await makeAdmin("n-admin");
  try {
    assert.equal((await api("/api/devices/" + device.id + "/policy", "PUT", { requireApproval: true })).status, 204);
    const waiting = await connect(device.id, asker, "user");
    assert.equal(waiting.first?.pending, "approval");
    const mine = (await feed()).items.find(n => n.kind === "approval")!;
    assert.equal(mine.state, "pending");
    assert.match(mine.title, /n-asker asks to connect to Noted/);
    assert.equal((await feed(admin)).items.filter(n => n.kind === "approval").length, 1, "Admins may approve");
    assert.equal((await feed(bystander)).items.some(n => n.kind === "approval"), false, "a User is not told");
    assert.equal((await feed(asker)).items.some(n => n.kind === "approval"), false, "nor is the person asking");

    // The Owner's open page hears the answer pushed, without asking.
    const ac = new AbortController();
    const stream = await fetch(base + "/api/notifications/stream", { headers: { origin, cookie: owner }, signal: ac.signal });
    assert.equal(stream.headers.get("content-type"), "text/event-stream");
    const reader = stream.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /event: notifications/);

    // The Admin approves: the Owner's copy shows it done, by whom, and a second answer finds nothing waiting.
    assert.equal((await api("/api/sessions/" + mine.ref + "/approve", "POST", undefined, admin)).status, 204);
    let pushed = "";
    while (!pushed.includes('"completed"')) pushed += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    const done = (await feed()).items.find(n => n.ref === mine.ref)!;
    assert.deepEqual([done.state, done.by], ["completed", "n-admin"]);
    assert.equal((await feed(admin)).items.find(n => n.ref === mine.ref)!.state, "completed");
    assert.equal((await api("/api/sessions/" + mine.ref + "/approve", "POST")).status, 404);
    await device.op("start");
    waiting.viewer.terminate();
    await wait(50);

    // Denied: each request resolves once. (The first asker's approval holds for a reconnect, so another person asks.)
    const again = await connect(device.id, bystander, "user");
    const second = (await feed()).items.find(n => n.kind === "approval" && n.state === "pending")!;
    assert.equal((await api("/api/sessions/" + second.ref, "DELETE")).status, 204);
    assert.equal((await feed(admin)).items.find(n => n.ref === second.ref)!.state, "denied");
    again.viewer.terminate();
  } finally {
    device.host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
});

const presence = async (id: string, as = owner) => (await feed(as)).items.filter(n => n.kind === "presence" && n.deviceId === id);
/** The device's app connects again with the same credential. */
async function reconnect(device: Awaited<ReturnType<typeof pair>>) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + device.credential, "x-remote-device": device.id } });
  await recorder(host).op("paired");
  return host;
}

test("a device that stays away is announced once, a short drop is not, and only its owner hears", { timeout: 20000 }, async () => {
  const device = await pair("Present");
  const user = member("p-user", device.id, "user");
  let host = device.host;
  try {
    assert.equal((await presence(device.id)).length, 0, "its owner has just added it");
    // Away for less than the grace period, and a connection that replaces another one.
    host.terminate();
    await wait(100);
    host = await reconnect(device);
    const second = await reconnect(device);
    host = second;
    await wait(1000);
    assert.equal((await presence(device.id)).length, 0, "a short drop says nothing");

    const went = Date.now();
    host.terminate();
    let after = await presence(device.id);
    for (const end = Date.now() + 5000; Date.now() < end && !after.length; await wait(25)) after = await presence(device.id);
    assert.deepEqual(after.map(n => n.title), ["Present is offline"]);
    assert.ok(Math.abs(after[0]!.createdAt - went) < 400, "the time it went, not the time it was announced");
    assert.equal((await presence(device.id, user)).length, 0, "a member who doesn't own it is not told");

    // Another name: the item follows it.
    update(d => { d.devices.find(x => x.id === device.id)!.name = "Renamed"; });
    await wait(400);
    assert.equal((await presence(device.id))[0]!.title, "Renamed is offline");
    host = await reconnect(device);
    const back = await presence(device.id);
    assert.deepEqual(back.map(n => [n.title, n.body]), [["Renamed is online again", "It was offline for 1 minute."]], "one item per device, replaced");
  } finally {
    host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
  assert.equal((await presence(device.id)).length, 0, "a removed device takes its items with it");
});

test("reading and deleting are per person, and a request that waits for an answer stays", { timeout: 20000 }, async () => {
  const device = await pair("Listed");
  const admin = member("d-admin", device.id, "user"), asker = member("d-asker", device.id, "user");
  await makeAdmin("d-admin");
  for (const text of ["one", "two", "three"]) notify(["owner", "d-admin"], { kind: "security", key: "t:" + text, title: text });
  try {
    const before = await feed();
    assert.ok(before.unread >= 3);
    const [one, two] = ["one", "two"].map(title => before.items.find(n => n.title === title)!);
    assert.equal((await api("/api/notifications/read", "POST", { ids: "all" })).status, 400);
    const read = await (await api("/api/notifications/read", "POST", { ids: [one!.id] })).json() as Feed;
    assert.equal(read.items.find(n => n.id === one!.id)!.read, true);
    assert.equal(((await (await api("/api/notifications/read", "POST", { all: true })).json()) as Feed).unread, 0);

    const left = await (await api("/api/notifications/" + two!.id, "DELETE")).json() as Feed;
    assert.ok(!left.items.some(n => n.title === "two") && left.items.some(n => n.title === "one"));
    assert.equal((await api("/api/notifications/" + two!.id, "DELETE")).status, 200, "deleting twice is no error");
    assert.ok((await feed(admin)).items.some(n => n.title === "two"), "the other person keeps theirs");

    assert.equal((await api("/api/devices/" + device.id + "/policy", "PUT", { requireApproval: true })).status, 204);
    const waiting = await connect(device.id, asker, "user");
    const request = (await feed()).items.find(n => n.kind === "approval" && n.state === "pending")!;
    assert.equal((await api("/api/notifications/" + request.id, "DELETE")).status, 409);
    const cleared = await (await api("/api/notifications", "DELETE")).json() as Feed;
    assert.deepEqual(cleared.items.map(n => n.id), [request.id], "all but the open request");
    assert.equal((await api("/api/sessions/" + request.ref, "DELETE")).status, 204);
    assert.equal((await api("/api/notifications/" + request.id, "DELETE")).status, 200, "answered, it can go");
    assert.equal((await feed()).items.length, 0);
    waiting.viewer.terminate();

    // Signed out, nothing can be read or deleted.
    assert.equal((await fetch(base + "/api/notifications", { headers: { origin } })).status, 401);
    assert.equal((await fetch(base + "/api/notifications", { method: "DELETE", headers: { origin } })).status, 401);
  } finally {
    device.host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
});

test("after a restart: items of removed devices go, and a device that doesn't come back is announced", { timeout: 20000 }, async () => {
  const file = join(dir, "restart.json"), auth = join(dir, "restart-auth.json");
  const at = Date.now() - 3 * 3600_000;
  const item = (id: string, title: string, createdAt = at) => ({ id: "n-" + id, kind: "presence", key: "presence:" + id, deviceId: id, title, state: "info", createdAt, read: false });
  // As an older version left it: no $presence, two devices with one name of which one is gone.
  writeFileSync(file, JSON.stringify({ owner: [item("gone", "Desk is online"), item("here", "Desk is online"), item("off", "Den is offline")] }));
  writeFileSync(auth, JSON.stringify({ ...load(), devices: ["here", "off"].map(id => ({ id, name: id === "here" ? "Desk" : "Den", type: "desktop", ownerId: "owner", settings: {} })) }));
  const script = `
    const { sweepPresence, presence } = await import("./presence.ts");
    const { presenceMemory, latestNote } = await import("./notifications.ts");
    const titles = () => ["gone", "here", "off"].map(id => latestNote("presence:" + id)?.title ?? null);
    const out = [];
    sweepPresence(); out.push(titles());
    presence("off", true); out.push([latestNote("presence:off").body]);
    await new Promise(r => setTimeout(r, 700));
    sweepPresence(); out.push(titles());
    console.log(JSON.stringify(out));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname, encoding: "utf8", windowsHide: true,
    env: { ...process.env, REMOTE_AUTH_FILE: auth, REMOTE_NOTIFICATIONS_FILE: file } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [[null, "Desk is online", "Den is offline"], ["It was offline for 3 hours."], [null, "Desk is offline", "Den is online again"]]);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([saved.$presence.here.told, saved.$presence.off.told], [false, true], "written as the process ends");
});

/** An invitation for these devices, used by a new person who then waits for approval. */
async function joins(username: string, deviceIds: string[], as = owner) {
  const made = await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds }, as);
  assert.equal(made.status, 201, await made.clone().text());
  const { url, pin } = await made.json() as { url: string; pin: string };
  const used = await api("/api/member/register", "POST", { token: new URL(url).hash.slice(1), pin, name: username, username, password: "correct horse battery" }, "");
  assert.equal(used.status, 200, await used.clone().text());
  return load().members!.find(m => m.username === username)!.id;
}
const about = async (id: string, as = owner) => (await feed(as)).items.filter(n => n.key === "account:" + id);

test("whoever can approve a waiting account is told once, and it ends for all of them however it is answered", { timeout: 30000 }, async () => {
  const device = await pair("Shared"), other = await pair("Private");
  const helper = member("w-helper", device.id, "user"), user = member("w-user", device.id, "user"), stranger = member("w-stranger", other.id, "user");
  await makeAdmin("w-helper");
  await makeAdmin("w-stranger");
  try {
    const first = await joins("w-first", [device.id]);
    await wait(300);
    const [mine, ...more] = await about(first);
    assert.equal(more.length, 0, "one item, however often access is checked");
    assert.deepEqual([mine!.kind, mine!.ref, mine!.state], ["approval", first, "pending"]);
    assert.match(mine!.title, /w-first.* is waiting for approval/);
    assert.equal((await about(first, helper)).length, 1, "a manager of the device");
    assert.equal((await about(first, user)).length, 0, "not someone who only has access");
    assert.equal((await about(first, stranger)).length, 0, "not an Admin without that device");
    assert.equal((await api(`/api/invitations/${first}/approve`, "POST", { userId: first })).status, 204);
    for (const as of [owner, helper]) assert.deepEqual((await about(first, as)).map(n => [n.state, n.by]), [["completed", "Owner"]]);

    const second = await joins("w-second", [device.id]);
    assert.equal((await api(`/api/grants/${second}/decline`, "POST", { userId: second })).status, 204);
    for (const as of [owner, helper]) assert.deepEqual((await about(second, as)).map(n => [n.state, n.by]), [["denied", "Owner"]]);

    const third = await joins("w-third", [device.id]);
    update(d => { d.members!.find(m => m.id === third)!.waiting!.until = Date.now() - 1; });
    await wait(600);
    assert.deepEqual((await about(third)).map(n => [n.state, n.by]), [["expired", undefined]]);

    // Someone who can no longer approve has nothing pending, and a deleted account has no list.
    const fourth = await joins("w-fourth", [device.id]);
    assert.equal((await about(fourth, helper))[0]!.state, "pending");
    assert.equal((await api("/api/users/w-helper/permissions", "PUT", { role: "User" })).status, 204);
    assert.equal((await about(fourth, helper))[0]!.state, "expired");
    assert.equal((await about(fourth))[0]!.state, "pending");
    assert.ok(noted().includes("w-helper"));
    assert.equal((await api("/api/users/w-helper", "DELETE", { confirm: "w-helper" })).status, 204);
    assert.ok(!noted().includes("w-helper"));
  } finally {
    device.host.terminate();
    other.host.terminate();
  }
});

test("a secure screen pauses input, everyone in the session is told, and only the device's managers hear a call for help", { timeout: 30000 }, async () => {
  const device = await pair("Guarded");
  const asker = member("s-asker", device.id, "user"), watcher = member("s-watcher", device.id, "view");
  const helper = member("s-helper", device.id, "user"), outsider = member("s-outsider", "nowhere", "user");
  await makeAdmin("s-helper");
  const secure = (reason: unknown) => device.host.send(JSON.stringify({ op: "secure-desktop", reason }));
  try {
    const session = await connect(device.id, asker, "user");
    assert.equal(session.first?.secureDesktop, null);
    const id = session.first!.sessionId as string;
    await device.op("start");
    const second = await connect(device.id, watcher, "view");
    const help = (as: string, which = id) => api(`/api/sessions/${which}/assistance`, "POST", {}, as);
    assert.equal((await help(asker)).status, 409, "nothing to help with");

    secure("uac");
    for (const v of [session, second]) assert.equal((await v.take(m => "secureDesktop" in m)).secureDesktop, "uac");
    const late = await connect(device.id, helper, "view");
    assert.equal(late.first?.secureDesktop, "uac", "someone who joins now knows too");
    session.viewer.send("down 65");
    session.viewer.send("move 1 2");
    session.viewer.send("ping");
    await session.take(m => m.pong === true);
    assert.equal(session.viewer.readyState, WebSocket.OPEN, "input is dropped, not refused");

    assert.equal((await help(watcher)).status, 403, "someone else's session");
    assert.equal((await help(watcher, second.first!.sessionId as string)).status, 409, "a viewer has nothing to type");
    assert.equal((await help(outsider)).status, 403);
    assert.equal((await help(asker)).status, 204);
    assert.equal((await help(asker)).status, 204, "asking twice is one request");
    const asked = async (as: string) => (await feed(as)).items.filter(n => n.key === "assistance:" + id);
    for (const as of [owner, helper]) assert.deepEqual((await asked(as)).map(n => [n.kind, n.state, n.deviceId]), [["assistance", "pending", device.id]]);
    for (const as of [asker, watcher, outsider]) assert.equal((await asked(as)).length, 0);

    // The answer comes at the computer: the health report or the message says the screen is gone.
    secure(null);
    assert.equal((await session.take(m => "secureDesktop" in m)).secureDesktop, null);
    for (const as of [owner, helper]) assert.equal((await asked(as))[0]!.state, "completed");
    device.json.length = 0;
    session.viewer.send("move 3 4");
    assert.equal((await device.op("input")).line, "move 3 4", "nothing typed behind the screen was kept");

    device.host.send(JSON.stringify({ op: "health", enabled: true, uptime: 2, monitors: [], secureDesktop: "locked" }));
    assert.equal((await session.take(m => "secureDesktop" in m)).secureDesktop, "locked");
    assert.equal((await help(asker)).status, 204);
    session.viewer.close();
    await wait(100);
    assert.equal((await asked(owner))[0]!.state, "expired", "the session ended first");
    const { events } = await (await api("/api/dashboard")).json() as { events: { text: string }[] };
    for (const text of ["Remote input paused by a Windows permission prompt", "Remote input resumed", "Asked for help with a secure screen"]) assert.ok(events.some(e => e.text === text), text);
  } finally {
    device.host.terminate();
  }
});

test("Administrative needs a Remote Connect that runs as administrator", { timeout: 15000 }, async () => {
  const device = await pair("Plain");
  const access = async () => ((await (await api("/api/dashboard")).json()) as { devices: { id: string; access: string }[] }).devices.find(d => d.id === device.id)!.access;
  try {
    assert.equal(await access(), "full");
    device.host.send(JSON.stringify({ op: "health", enabled: true, uptime: 1, monitors: [] }));
    await wait(50);
    assert.equal(await access(), "user");
    const session = await connect(device.id, owner, "full");
    assert.equal(session.first?.access, "user");
    session.viewer.close();
  } finally {
    device.host.terminate();
  }
});
