// A tab that stays in the background: the server lowers the stream, ends it and holds the session for that person,
// then lets the device go (the Owner's is never let go), and refuses anyone else meanwhile. It also checks the live
// quality line a viewer sends. The clock is moved, as in permissions.test.ts, so none of it waits in real time.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import type { Grant } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-focus-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_TEST_HEARTBEAT_MS: "100000" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { healthReport } = await import("./host-health.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const cookie = (token: string) => "__Host-remote_session=" + token;
const owner = cookie(createSession(load().revision));
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const S = 1000, MIN = 60_000;

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const fresh = () => update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
const api = (path: string, method = "GET", body?: object, as = owner) =>
  (method !== "GET" && fresh(), fetch(base + path, { method, headers: { origin, cookie: as, "content-type": "application/json" }, body: body && JSON.stringify(body) }));

async function receive(socket: WebSocket, ms = 3000) {
  const [payload] = await once(socket, "message", { signal: AbortSignal.timeout(ms) });
  return JSON.parse(payload.toString());
}

/** Every JSON message a socket gets, so none is missed between two awaits. */
function recorder(socket: WebSocket) {
  const queue: { op?: string; [key: string]: unknown }[] = [];
  socket.on("message", (data: Buffer, binary: boolean) => { if (!binary) try { queue.push(JSON.parse(data.toString())); } catch { /* not JSON */ } });
  const take = async (match: string | ((m: { op?: string; [key: string]: unknown }) => boolean), ms = 3000) => {
    const test = typeof match === "string" ? (m: { op?: string }) => m.op === match : match;
    for (const end = realNow() + ms; realNow() < end;) {
      const i = queue.findIndex(test);
      if (i >= 0) return queue.splice(i, 1)[0]!;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("Nothing matching arrived: " + JSON.stringify(queue));
  };
  /** Whether nothing matching arrives within `ms`. */
  const none = async (match: string | ((m: { op?: string; [key: string]: unknown }) => boolean), ms = 500) => {
    const test = typeof match === "string" ? (m: { op?: string }) => m.op === match : match;
    await new Promise(resolve => setTimeout(resolve, ms));
    return !queue.some(test);
  };
  return { queue, take, none };
}

async function pair(name: string, health: Record<string, unknown> = { liveTune: true }) {
  update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  const { deviceId, credential } = await pairDevice(base, origin, owner, name);
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
  assert.equal((await receive(host)).op, "paired");
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [], ...health }));
  await new Promise(r => setTimeout(r, 25));
  return { host, id: deviceId as string, ...recorder(host) };
}

/** The computer's next health message, with a check run after it. */
async function report(host: WebSocket, health: Record<string, unknown>) {
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [], ...health }));
  await new Promise(r => setTimeout(r, 450));
}

function grant(username: string, deviceId: string, access: "full" | "user" | "view") {
  update(d => { if (!d.members?.some(m => m.id === username)) (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString() });
    d.grants.push({ id: "g-" + username + deviceId, userId: username, deviceId, access, expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true,
    permissions: { elevated: true } } as Grant); });
  return cookie(memberSession(username));
}

async function connect(id: string, as: string, mode: string, replaceSession?: string) {
  const viewer = new WebSocket(ws + "/api/stream/" + id, { headers: { origin, cookie: as } });
  await once(viewer, "open");
  let code: number | undefined, reason = "";
  const first = Promise.race([receive(viewer), once(viewer, "close").then(([c, r]) => { code = c; reason = String(r); return undefined; })]);
  viewer.send(JSON.stringify({ access: mode, replaceSession, stream_fps: 60, stream_bitrate_auto: false, stream_bitrate: 20000 }));
  const intro = await first;
  return { viewer, first: intro, code, reason, ...recorder(viewer) };
}

const closed = async (socket: WebSocket) => (await once(socket, "close", { signal: AbortSignal.timeout(4000) }))[0] as number;
// Wait first, so a line just sent (`focus 0`) is read by the server before the clock jumps, then let a check run.
const away = async (ms: number) => { await new Promise(r => setTimeout(r, 150)); offset += ms; await new Promise(r => setTimeout(r, 450)); };
const sessionsOf = async (as = owner) => (await (await api("/api/dashboard", "GET", undefined, as)).json() as { sessions: { id: string; user: string; held?: boolean; deviceId: string }[]; devices: { id: string; status: string }[] });

test("a tab that stays away is slowed after 15 seconds, restored the moment it returns, and ended after a minute", { timeout: 30000 }, async () => {
  const { host, id, take, none } = await pair("Away");
  const alice = grant("alice", id, "user");
  const seat = await connect(id, alice, "user");
  assert.equal(seat.first.liveTune, true, "the stream is told the host adapts without reconnecting");
  await take("start");
  // In front: nothing changes however long it runs.
  await away(40 * S);
  assert.ok(await none("tune", 200));
  // Away for a few seconds: not yet.
  seat.viewer.send("focus 0");
  await away(14 * S);
  assert.ok(await none("tune", 200), "under 15 seconds nothing is lowered");
  await away(2 * S);
  const lowered = await take("tune");
  assert.deepEqual([lowered.fps, lowered.scale], [5, 50]);
  assert.equal(lowered.kbps, 5000, "a quarter of the 20 Mbps the stream started at");
  assert.deepEqual(await seat.take(m => "throttled" in m), { throttled: true });
  // Back in front: full quality at once, not at the next check.
  seat.viewer.send("focus 1");
  const restored = await take("tune");
  assert.deepEqual([restored.kbps, restored.fps, restored.scale], [20000, 0, 100]);
  assert.deepEqual(await seat.take(m => "throttled" in m), { throttled: false });
  // Away again, for a minute: the live stream ends, the host is told to stop and the viewer gets the pause code.
  seat.viewer.send("focus 0");
  await away(16 * S);
  await take("tune");
  const ended = closed(seat.viewer);
  await away(45 * S);
  assert.equal(await ended, 4013);
  await take("stop");
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("a paused session is held for its person: nobody else may take the device, they come back to it, and it is released after five minutes", { timeout: 40000 }, async () => {
  const { host, id, take } = await pair("Held");
  const alice = grant("alice2", id, "user");
  const bob = grant("bob2", id, "user");
  const seat = await connect(id, alice, "user");
  await take("start");
  seat.viewer.send("focus 0");
  const paused = closed(seat.viewer);
  await away(61 * S);
  assert.equal(await paused, 4013);
  await take("stop");

  // The device shows as in use and the held session is listed, marked held, for the person and the owner.
  const listed = await sessionsOf(owner);
  const held = listed.sessions.find(s => s.deviceId === id && s.held);
  assert.ok(held, "the owner sees the held session");
  assert.equal(held.user, "alice2");
  assert.equal(listed.devices.find(d => d.id === id)?.status, "connected");
  assert.ok((await sessionsOf(alice)).sessions.some(s => s.id === held.id && s.held), "so does the person");
  // Like any live session it shows to everyone, but only its person and administrators may end it.
  const seen = (await sessionsOf(bob)).sessions.find(s => s.held) as { canDisconnect?: boolean } | undefined;
  assert.ok(seen, "everyone sees who is connected");
  assert.equal(seen.canDisconnect, false, "another user cannot end it");

  // Someone else is refused, and so is the owner without naming the session: the device is not free.
  const other = await connect(id, bob, "user");
  assert.equal(other.first, undefined);
  assert.equal(other.code, 4009);
  assert.match(other.reason, /Held for someone who stepped away/);
  const owned = await connect(id, owner, "view");
  assert.equal(owned.code, 4009);
  // The owner, who administers the device, may take it over by naming the held session. The take-over ends the hold.
  const takeover = await connect(id, owner, "view", held.id);
  assert.equal(takeover.first.access, "view");
  await take("start");
  takeover.viewer.close();
  await take("stop");
  await new Promise(r => setTimeout(r, 150));

  // Alice's slot is gone with the take-over: she is an ordinary visitor again.
  const again = await connect(id, alice, "user");
  assert.equal(again.first.access, "user");
  await take("start");

  // A second time away: this time she comes back inside the hold and gets her slot, not a refusal.
  again.viewer.send("focus 0");
  const pausedAgain = closed(again.viewer);
  await away(61 * S);
  assert.equal(await pausedAgain, 4013);
  await take("stop");
  const back = await connect(id, alice, "user");
  assert.equal(back.first.access, "user", "the person it is held for may resume");
  await take("start");
  assert.equal(back.first.sessionId === held.id, false, "a new stream, on the same device and access level");
  assert.ok(!(await sessionsOf(owner)).sessions.some(s => s.held), "resuming ends the hold");

  // Away and not coming back: after five minutes from the moment the tab left, the device is free.
  back.viewer.send("focus 0");
  const lost = closed(back.viewer);
  await away(61 * S);
  assert.equal(await lost, 4013);
  await take("stop");
  assert.equal((await connect(id, bob, "user")).code, 4009, "still held at 4 minutes");
  await away(3 * MIN);
  assert.equal((await connect(id, bob, "user")).code, 4009, "still held at 4 minutes 2 seconds");
  await away(2 * MIN);
  const free = await connect(id, bob, "user");
  assert.equal(free.first.access, "user", "released after five minutes");
  await take("start");
  free.viewer.close();
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("the owner's session is paused and held but never released", { timeout: 40000 }, async () => {
  const { host, id, take } = await pair("Owner away");
  const carol = grant("carol", id, "user");
  const mine = await connect(id, owner, "full");
  await take("start");
  mine.viewer.send("focus 0");
  const paused = closed(mine.viewer);
  await away(61 * S);
  assert.equal(await paused, 4013);
  await take("stop");
  await away(20 * MIN);
  assert.equal((await connect(id, carol, "user")).code, 4009, "twenty minutes later the owner's hold stands");
  const back = await connect(id, owner, "full");
  assert.equal(back.first.access, "full");
  await take("start");
  back.viewer.close();
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("a device can turn the behaviour off, and the owner's timings are validated and used", { timeout: 40000 }, async () => {
  const { host, id, take, none } = await pair("Setting");
  const dave = grant("dave", id, "user");
  // Off for this device: a tab away for ten minutes is neither lowered nor ended.
  assert.ok((await api("/api/devices/" + id, "PATCH", { name: "Setting", settings: { focus_throttle: false } })).ok);
  const seat = await connect(id, dave, "user");
  await take("start");
  seat.viewer.send("focus 0");
  await away(10 * MIN);
  assert.ok(await none("tune", 200));
  assert.equal(seat.viewer.readyState, WebSocket.OPEN);
  seat.viewer.close();
  await take("stop");
  assert.ok((await api("/api/devices/" + id, "PATCH", { name: "Setting", settings: { focus_throttle: true } })).ok);

  // The timings: only in order and inside their limits.
  const server = load().server as Record<string, unknown>;
  const save = (changes: Record<string, unknown>) => api("/api/settings", "PUT", { ...server, ...changes });
  assert.equal((await save({ focus_throttle_after_seconds: 4 })).status, 400, "below 5 seconds");
  assert.equal((await save({ focus_throttle_after_seconds: 301 })).status, 400);
  assert.equal((await save({ focus_pause_after_seconds: 14 })).status, 400);
  assert.equal((await save({ focus_release_after_minutes: 0 })).status, 400);
  assert.equal((await save({ focus_release_after_minutes: 121 })).status, 400);
  assert.equal((await save({ focus_throttle_after_seconds: 90, focus_pause_after_seconds: 60 })).status, 400, "pause must come after throttling");
  assert.equal((await save({ focus_pause_after_seconds: 600, focus_release_after_minutes: 5 })).status, 400, "release must come after pausing");
  assert.equal((await save({ focus_throttle_after_seconds: "15" })).status, 400);
  assert.equal((await save({ focus_throttle_after_seconds: 5, focus_pause_after_seconds: 20, focus_release_after_minutes: 2 })).status, 204);
  // A member may not edit them.
  assert.equal((await api("/api/settings", "PUT", { ...server, focus_release_after_minutes: 9 }, dave)).status, 404);

  const quick = await connect(id, dave, "user");
  await take("start");
  quick.viewer.send("focus 0");
  await away(6 * S);
  assert.deepEqual([(await take("tune")).fps], [5], "5 seconds is the owner's choice now");
  const ended = closed(quick.viewer);
  await away(15 * S);
  assert.equal(await ended, 4013, "paused after 20 seconds");
  await take("stop");
  assert.equal((await connect(id, grant("erin", id, "user"), "user")).code, 4009);
  await away(2 * MIN);
  const free = await connect(id, grant("erin", id, "user"), "user");
  assert.equal(free.first.access, "user", "released after two minutes");
  free.viewer.close();
  update(d => { d.server = server as typeof d.server; });
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("a computer that keeps inactive people connected only has its stream lowered, and pauses it again once that is turned on", { timeout: 40000 }, async () => {
  const { host, id, take, none } = await pair("Keeps people", { liveTune: true, autoDisconnect: false });
  const hana = grant("hana", id, "user");
  const seat = await connect(id, hana, "user");
  await take("start");
  seat.viewer.send("focus 0");
  await away(16 * S);
  assert.equal((await take("tune")).fps, 5, "the quality is still lowered");
  assert.deepEqual(await seat.take(m => "throttled" in m), { throttled: true });
  await away(20 * MIN);
  assert.equal(seat.viewer.readyState, WebSocket.OPEN, "neither paused nor released");
  assert.ok(await none(m => m.op === "tune" || m.op === "stop", 200), "and it stays lowered");
  // Turned on again: not ended that instant, but paused once the rest of the time has passed.
  await report(host, { liveTune: true, autoDisconnect: true });
  assert.equal(seat.viewer.readyState, WebSocket.OPEN);
  const paused = closed(seat.viewer);
  await away(46 * S);
  assert.equal(await paused, 4013);
  await take("stop");
  // A hold from before keeps its own rules when the computer turns it off.
  await report(host, { liveTune: true, autoDisconnect: false });
  const ivan = grant("ivan", id, "user");
  assert.equal((await connect(id, ivan, "user")).code, 4009, "still held");
  await away(5 * MIN);
  const free = await connect(id, ivan, "user");
  assert.equal(free.first.access, "user", "released on time");
  free.viewer.close();
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("a computer that keeps hidden tabs at full quality restores a lowered stream, and still pauses it", { timeout: 40000 }, async () => {
  const { host, id, take, none } = await pair("Keeps quality");
  const jan = grant("jan", id, "user");
  const seat = await connect(id, jan, "user");
  await take("start");
  seat.viewer.send("focus 0");
  await away(16 * S);
  assert.equal((await take("tune")).fps, 5);
  assert.deepEqual(await seat.take(m => "throttled" in m), { throttled: true });
  // Turned off on the computer while the stream is lowered: full quality comes back without the tab returning.
  await report(host, { liveTune: true, lowerHidden: false });
  assert.deepEqual(pick(await take("tune")), [20000, 0, 100]);
  assert.deepEqual(await seat.take(m => "throttled" in m), { throttled: false });
  await away(20 * S);
  assert.ok(await none("tune", 200), "and is not lowered again");
  const paused = closed(seat.viewer);
  await away(25 * S);
  assert.equal(await paused, 4013, "pausing follows the other setting");
  await take("stop");

  // Both off: nothing happens however long the tab is away. The device's own setting is on.
  await report(host, { liveTune: true, lowerHidden: false, autoDisconnect: false });
  const back = await connect(id, jan, "user");
  await take("start");
  back.viewer.send("focus 0");
  await away(60 * MIN);
  assert.ok(await none(m => m.op === "tune" || m.op === "stop", 200));
  assert.equal(back.viewer.readyState, WebSocket.OPEN);
  // The device's own setting is off: the computer cannot turn it on.
  assert.ok((await api("/api/devices/" + id, "PATCH", { name: "Keeps quality", settings: { focus_throttle: false } })).ok);
  await report(host, { liveTune: true, lowerHidden: true, autoDisconnect: true });
  await away(10 * MIN);
  assert.ok(await none(m => m.op === "tune" || m.op === "stop", 200));
  assert.equal(back.viewer.readyState, WebSocket.OPEN);
  back.viewer.close();
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("only a literal false from the computer turns either behaviour off", () => {
  const read = (extra: object) => {
    const h = healthReport({ op: "health", enabled: true, uptime: 1, monitors: [], ...extra });
    return [h?.autoDisconnect, h?.lowerHidden];
  };
  assert.deepEqual(read({}), [true, true], "older hosts");
  assert.deepEqual(read({ autoDisconnect: false }), [false, true]);
  assert.deepEqual(read({ lowerHidden: false }), [true, false]);
  for (const odd of [null, 0, "", "false", {}]) assert.deepEqual(read({ autoDisconnect: odd, lowerHidden: odd }), [true, true]);
});

test("the viewer's quality line is held to the stream's limits, rate limited and passed only to hosts that take it", { timeout: 20000 }, async () => {
  const { host, id, take, none } = await pair("Tune");
  const fay = grant("fay", id, "view");
  const seat = await connect(id, fay, "view");
  await take("start");
  seat.viewer.send("tune 6000 30 50");
  assert.deepEqual(pick(await take("tune")), [6000, 30, 50], "any session may lower the stream, view only included");
  // Above the stream's own limits: lowered to them.
  await new Promise(r => setTimeout(r, 300));
  seat.viewer.send("tune 90000 144 100");
  assert.deepEqual(pick(await take("tune")), [20000, 60, 100]);
  // Malformed, out of range and too fast: nothing reaches the host, and the stream stays up.
  await new Promise(r => setTimeout(r, 300));
  for (const bad of ["tune 6000 30", "tune 400 30 50", "tune 6000 3 50", "tune 6000 30 10", "tune 6000 30 150", "tune a b c", "tune 6000 30 50 9"]) seat.viewer.send(bad);
  assert.ok(await none("tune", 400));
  assert.equal(seat.viewer.readyState, WebSocket.OPEN);
  seat.viewer.send("tune 5000 30 60");
  seat.viewer.send("tune 4000 30 60");
  assert.deepEqual(pick(await take("tune")), [5000, 30, 60]);
  assert.ok(await none("tune", 400), "a second line inside a quarter of a second is dropped");
  // The same line again changes nothing.
  await new Promise(r => setTimeout(r, 300));
  seat.viewer.send("tune 5000 30 60");
  assert.ok(await none("tune", 300));
  seat.viewer.close();
  host.terminate();

  // A host from before the line is never sent it, and the stream does not claim it adapts live.
  const old = await pair("Old host", {});
  const gil = grant("gil", old.id, "view");
  const stream = await connect(old.id, gil, "view");
  assert.equal(stream.first.liveTune, false);
  await old.take("start");
  stream.viewer.send("tune 6000 30 50");
  stream.viewer.send("focus 0");
  await away(16 * S);
  assert.ok(await old.none("tune", 300));
  stream.viewer.close();
  old.host.terminate();
  await api("/api/devices/" + id, "DELETE");
  await api("/api/devices/" + old.id, "DELETE");
});

const pick = (m: { [key: string]: unknown }) => [m.kbps, m.fps, m.scale];
