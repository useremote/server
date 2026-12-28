// Shared sessions: one controller and View only viewers on one host stream, viewer restrictions by rank, and leaving.
// The host here is simulated: a WebSocket that speaks the bridge protocol, with no engine behind it.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import type { Grant } from "./store.ts";
import { blocks, mayTakeIdleSeat } from "./sessions.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-sessions-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_TEST_HEARTBEAT_MS: "100000" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { NO_MORE_VIEWERS } = await import("./devices.ts");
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
  return { host, id: deviceId as string, ...log };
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
const closed = async (socket: WebSocket) => (await once(socket, "close", { signal: AbortSignal.timeout(6000) }))[0] as number;
/** Someone with no access to a device is refused before the socket opens. */
async function upgradeRefused(id: string, as: string) {
  const viewer = new WebSocket(ws + "/api/stream/" + id, { headers: { origin, cookie: as } });
  const [error] = await once(viewer, "error") as [Error];
  return error.message;
}
/** A host record of the stream: its 16-byte id, a type byte and data. */
const record = (id: string, type: number, ...data: number[]) => Buffer.concat([Buffer.from(id, "hex"), Buffer.from([type, ...data])]);

test("a controller's 'no more viewers' keeps out only its own standing on the device and below", () => {
  // 0: was given access. 1: manages the device. 2: owns it.
  const kept = [[true, false, false], [true, true, false], [true, true, true]];
  for (const blocker of [0, 1, 2] as const) for (const joiner of [0, 1, 2] as const)
    assert.equal(blocks(blocker, joiner), kept[blocker]![joiner], `${blocker} blocking ${joiner}`);
  assert.equal(mayTakeIdleSeat(0, 0), true);
  assert.equal(mayTakeIdleSeat(1, 0), false, "someone who was given access never displaces a watching manager");
  assert.equal(mayTakeIdleSeat(1, 2), true);
});

test("keyframe requests wait for approval and need no input permission", { timeout: 15000 }, async () => {
  const device = await pair("Recovery approval");
  const account = member("recovery-view", device.id, "view");
  try {
    assert.equal((await api("/api/devices/" + device.id + "/policy", "PUT", { requireApproval: true })).status, 204);
    const view = await connect(device.id, account, "view");
    try {
      assert.equal(view.first?.pending, "approval");
      view.viewer.send("keyframe");
      view.viewer.send("ping");
      await view.take(m => m.pong === true);
      assert.equal(device.json.some(m => m.op === "keyframe"), false);

      const dashboard = await (await api("/api/dashboard")).json() as { sessions: { id: string; user: string }[] };
      const pending = dashboard.sessions.find(s => s.user === "recovery-view");
      assert.ok(pending);
      assert.equal((await api("/api/sessions/" + pending.id + "/approve", "POST", {})).status, 204);
      const intro = await view.take(m => m.sessionId === pending.id);
      assert.equal((intro.permissions as { input: boolean }).input, false);
      assert.equal((await device.op("start")).id, pending.id);
      view.viewer.send("keyframe");
      assert.equal((await device.op("keyframe")).id, pending.id);
      assert.equal(view.viewer.readyState, WebSocket.OPEN);
    } finally {
      view.viewer.terminate();
    }
  } finally {
    device.host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
});

test("viewers share the controller's stream, start at a keyframe, and send no input", { timeout: 15000 }, async () => {
  const device = await pair("Shared");
  const control = member("ctl", device.id, "user"), watcher = member("watch", device.id, "user");
  try {
    const ctl = await connect(device.id, control, "user");
    assert.equal(ctl.first?.access, "user");
    const start = await device.op("start");
    const id = String(start.id);
    await device.take(m => m.op === "participants");
    device.host.send(record(id, 1, 0xaa));
    device.host.send(record(id, 2, 0xbb));
    await wait(50);

    const view = await connect(device.id, watcher, "user");
    assert.equal(view.first?.shared, true);
    assert.equal(view.first?.access, "view", "the control seat is taken: View only");
    assert.equal(view.first?.codec, ctl.first?.codec, "the same stream");
    assert.deepEqual((view.first?.permissions as Record<string, boolean>), { input: false, elevated: false, displays: false, clipboard: false, files: false, audio: true });
    assert.equal((await device.op("keyframe")).id, id, "the host is asked for a fresh keyframe");
    const listed = await device.take(m => m.op === "participants" && (m.list as unknown[]).length === 2);
    assert.deepEqual((listed.list as { name: string; seat: string; access: string }[]).map(p => [p.name, p.seat, p.access]), [["ctl", "control", "control"], ["watch", "view", "view"]]);
    const seen = await view.take(m => Array.isArray(m.participants));
    assert.equal((seen.participants as { you?: boolean; seat: string }[]).find(p => p.you)?.seat, "view");
    assert.equal(seen.event, undefined, "nobody is told about themselves");
    assert.equal((await ctl.take(m => (m.participants as unknown[] | undefined)?.length === 2)).event, "watch joined as a viewer");
    const shown = (await (await api("/api/dashboard")).json() as { devices: { id: string; activity: [string, string][] }[] }).devices.find(d => d.id === device.id)!.activity.map(a => a[0]);
    assert.ok(shown.some(text => text.startsWith("ctl: Session started")), "Recent activity names the person: " + shown.join(" | "));
    assert.ok(!shown.some(text => /(^|: )(Connected|Disconnected)$/.test(text)), "the computer coming online is left out");
    await wait(50);
    device.host.send(record(id, 2, 0xb0));
    await wait(1150);
    device.host.send(record(id, 2, 0xb1));
    assert.equal((await device.op("keyframe")).id, id, "asked again while the joiner still waits");
    assert.deepEqual(view.binary, [], "a joiner gets nothing it can't decode");
    device.host.send(record(id, 1, 0xab));

    device.host.send(record(id, 2, 0xcc));
    device.host.send(record(id, 3, 0xdd));
    await wait(80);
    assert.deepEqual(ctl.binary.map(b => [...b]), [[1, 0xaa], [2, 0xbb], [2, 0xb0], [2, 0xb1], [1, 0xab], [2, 0xcc], [3, 0xdd]]);
    assert.deepEqual(view.binary.map(b => [...b]), [[1, 0xab], [2, 0xcc], [3, 0xdd]], "fanned out, not encoded again");

    // Only the controller's input reaches the host. A viewer's is dropped without ending its session.
    view.viewer.send("move 1 1");
    view.viewer.send("key 65 1");
    await wait(100);
    assert.equal(device.json.some(m => m.op === "input"), false);
    assert.equal(view.viewer.readyState, WebSocket.OPEN);
    ctl.viewer.send("move 2 2");
    assert.equal((await device.op("input")).line, "move 2 2");

    await wait(1100);
    ctl.viewer.send("keyframe");
    assert.equal((await device.op("keyframe")).id, id);
    // The watcher skips immediately even when the shared rate limit suppresses its request.
    view.viewer.send("keyframe");
    view.viewer.send("ping");
    await view.take(m => m.pong === true);
    device.host.send(record(id, 2, 0x31));
    await wait(50);
    assert.equal(device.json.some(m => m.op === "keyframe"), false);
    assert.deepEqual([...ctl.binary.at(-1)!], [2, 0x31]);
    assert.deepEqual([...view.binary.at(-1)!], [3, 0xdd]);
    await wait(1100);
    view.viewer.send("keyframe");
    assert.equal((await device.op("keyframe")).id, id, "a watcher uses the controller's stream id");
    device.host.send(record(id, 1, 0x32));
    await wait(50);
    assert.deepEqual([...view.binary.at(-1)!], [1, 0x32]);
    // A viewer has no mode to change.
    assert.equal((await api("/api/sessions/" + String(view.first?.sessionId) + "/access", "POST", { level: "user" }, watcher)).status, 409);

    // Both are listed as sessions, with their seats.
    const sessions = (await (await api("/api/dashboard")).json() as { sessions: { user: string; seat: string }[] }).sessions;
    assert.deepEqual(sessions.filter(s => s.user === "ctl" || s.user === "watch").map(s => [s.user, s.seat]).sort(), [["ctl", "control"], ["watch", "view"]]);

    // Revoking the viewer's access ends the viewer alone.
    const ended = closed(view.viewer);
    update(d => { d.grants = d.grants.filter(g => g.userId !== "watch"); });
    assert.equal(await ended, 4001);
    assert.equal(ctl.viewer.readyState, WebSocket.OPEN, "the controller goes on");
    ctl.viewer.terminate();
  } finally {
    device.host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
});

test("viewer restrictions follow rank, and never admit anyone otherwise refused", { timeout: 15000 }, async () => {
  const device = await pair("Restricted");
  const user = member("r-user", device.id, "user"), other = member("r-other", device.id, "user");
  const admin = member("r-admin", device.id, "user"), admin2 = member("r-admin2", device.id, "user");
  await makeAdmin("r-admin");
  await makeAdmin("r-admin2");
  const outsider = member("r-outsider", "another-device", "user");
  try {
    const ctl = await connect(device.id, user, "user");
    const sessionId = String(ctl.first?.sessionId);
    await device.op("start");
    // Only the controller chooses, and only with a real yes or no.
    assert.equal((await api("/api/sessions/" + sessionId + "/viewers", "POST", { allow: false }, other)).status, 403);
    assert.equal((await api("/api/sessions/" + sessionId + "/viewers", "POST", { allow: "no" }, user)).status, 400);
    assert.equal((await api("/api/sessions/" + sessionId + "/viewers", "POST", { allow: false }, user)).status, 204);
    const notice = await ctl.take(m => m.restricted === true);
    assert.match(String(notice.event), /stopped more viewers/);

    // A User blocks Users. An Admin and the Owner still join.
    const refused = await connect(device.id, other, "view");
    assert.equal(refused.code, 4009);
    assert.equal(refused.reason, NO_MORE_VIEWERS);
    const byAdmin = await connect(device.id, admin, "view");
    assert.equal(byAdmin.first?.shared, true);
    const byOwner = await connect(device.id, owner, "view");
    assert.equal(byOwner.first?.shared, true);
    // A viewer can't change who may watch.
    assert.equal((await api("/api/sessions/" + String(byAdmin.first?.sessionId) + "/viewers", "POST", { allow: true }, admin)).status, 409);
    // Someone with no access to the device is refused before any restriction matters, allowed or not.
    assert.match(await upgradeRefused(device.id, outsider), /403/);
    assert.equal((await api("/api/sessions/" + sessionId + "/viewers", "POST", { allow: true }, user)).status, 204);
    assert.match(await upgradeRefused(device.id, outsider), /403/, "allowing viewers grants nothing");
    for (const s of [byAdmin, byOwner]) s.viewer.terminate();
    ctl.viewer.terminate();
    await wait(50);

    // An Admin blocks Users and Admins. The Owner still joins.
    const adminCtl = await connect(device.id, admin, "user");
    await device.op("start");
    assert.equal((await api("/api/sessions/" + String(adminCtl.first?.sessionId) + "/viewers", "POST", { allow: false }, admin)).status, 204);
    assert.equal((await connect(device.id, user, "view")).code, 4009);
    assert.equal((await connect(device.id, admin2, "view")).code, 4009);
    const owners = await connect(device.id, owner, "view");
    assert.equal(owners.first?.shared, true);
    owners.viewer.terminate();
    adminCtl.viewer.terminate();
    await wait(50);

    // The Owner blocks everyone, Admins included.
    const ownerCtl = await connect(device.id, owner, "user");
    await device.op("start");
    assert.equal((await api("/api/sessions/" + String(ownerCtl.first?.sessionId) + "/viewers", "POST", { allow: false })).status, 204);
    assert.equal((await connect(device.id, admin, "view")).code, 4009);
    assert.equal((await connect(device.id, user, "view")).code, 4009);
    ownerCtl.viewer.terminate();
  } finally {
    device.host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
});

test("viewers reconnect when the controller leaves, and the person at the computer can end anyone", { timeout: 15000 }, async () => {
  const device = await pair("Leaving");
  const user = member("l-user", device.id, "user"), watcher = member("l-watch", device.id, "user");
  try {
    const ctl = await connect(device.id, user, "user");
    await device.op("start");
    const view = await connect(device.id, watcher, "view");
    assert.equal(view.first?.shared, true);
    // Remote Connect disconnects the viewer: its connection ends, the controller's goes on and hears of it.
    const viewEnded = closed(view.viewer);
    device.host.send(JSON.stringify({ op: "participant-end", id: view.first?.sessionId }));
    assert.equal(await viewEnded, 4001);
    assert.match(String((await ctl.take(m => typeof m.event === "string" && m.event.includes("left"))).event), /l-watch left/);
    assert.equal(ctl.viewer.readyState, WebSocket.OPEN);

    // In the dashboard whoever manages the device can too, also from inside the session, and nobody else.
    const boss = await connect(device.id, owner, "view");
    const list = (m: Record<string, unknown>) => m.participants as { name: string; you?: boolean; ends?: boolean }[] | undefined;
    const ends = (m: Record<string, unknown>) => list(m)!.filter(p => p.ends).map(p => p.name);
    const guest = await connect(device.id, watcher, "view");
    assert.deepEqual(ends(await boss.take(m => list(m)?.length === 3)).sort(), ["l-user", "l-watch"]);
    assert.deepEqual(ends(await ctl.take(m => list(m)?.length === 3)), [], "a User stands above nobody");
    const guestId = "/api/sessions/" + String(guest.first?.sessionId);
    assert.equal((await api(guestId, "DELETE", undefined, user)).status, 403);
    const why = once(guest.viewer, "close");
    assert.equal((await api(guestId, "DELETE")).status, 204);
    const [code, said] = await why;
    assert.deepEqual([code, String(said)], [4001, "Ended by administrator"]);
    assert.equal(ctl.viewer.readyState, WebSocket.OPEN);
    boss.viewer.terminate();

    // The controller leaves: viewers are told to connect again (4014), and the host stops the stream.
    const again = await connect(device.id, watcher, "view");
    const rejoin = closed(again.viewer);
    ctl.viewer.close();
    assert.equal(await rejoin, 4014);
    await device.op("stop");
    // Reconnecting, the first one in holds the stream.
    const next = await connect(device.id, watcher, "view");
    assert.equal(next.first?.shared, undefined);
    assert.equal(next.first?.access, "view");
    await device.op("start");
    // A watching holder leaves the control seat to someone who wants it: the holder comes back as a viewer.
    const back = closed(next.viewer);
    const taker = await connect(device.id, user, "user");
    assert.equal(taker.first?.access, "user");
    assert.equal(await back, 4014);
    taker.viewer.terminate();
  } finally {
    device.host.terminate();
    await api("/api/devices/" + device.id, "DELETE");
  }
});
