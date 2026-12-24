import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { connect } from "node:net";
import { allowedInput, encoderTuning, readEngineStats, resolutionLimit, streamConfig } from "@remote/engine-client";

const dir = mkdtempSync(join(tmpdir(), "remote-access-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: file, REMOTE_TEST_HEARTBEAT_MS: "1000" });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { issueCode, redeem } = await import("./pair-for-tests.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
/** The permanent id of the account that has this username now. */
const idOf = (username: string) => load().members!.find(m => m.username === username)!.id;
/** Seeds an account with grants, as if it had been invited and approved. The id is the username, which is fine for a fixture. */
const seedAccount = (username: string, grants: { id: string; deviceId: string; access: "full" | "user" | "view" }[]) => update(d => {
  (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString() });
  for (const g of grants) d.grants.push({ ...g, userId: username, expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true });
});
const owner = "__Host-remote_session=" + createSession(load().revision);
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** These tests move the clock: keep the owner's sign-in recently verified, as the dashboard's "Confirm it's you" would. */
const fresh = () => update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });

function api(path: string, method = "GET", body?: object, cookie = owner) {
  if (method !== "GET") fresh();
  return fetch(base + path, { method, headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
}

const PASSWORD = "correct horse battery staple";

/** A signed-in session for an account that already has a grant. */
function member(username: string) {
  return "__Host-remote_session=" + memberSession(username);
}

/** Makes an invitation, opens it as a new person who chooses a username and a password, and returns their waiting session. */
async function invited(body: object, username: string) {
  const made = await api("/api/invitations", "POST", { delivery: "copy", hours: 1, ...body });
  assert.equal(made.status, 201);
  const { url, pin } = await made.json() as { url: string; pin: string };
  const token = new URL(url).hash.slice(1);
  const registered = await api("/api/member/register", "POST", { token, pin, name: username, username, password: PASSWORD }, "");
  assert.equal(registered.status, 200);
  return { token, cookie: registered.headers.get("set-cookie")!.split(";")[0]! };
}

async function receive(socket: WebSocket) {
  const [payload] = await once(socket, "message", { signal: AbortSignal.timeout(3000) });
  return JSON.parse(payload.toString());
}

/** The next message that isn't the file transfer greeting, which the server repeats on a timer when abilities change. */
async function receiveStream(socket: WebSocket) {
  for (;;) {
    const message = await receive(socket);
    if (!message.transfer) return message;
  }
}

function hostSocket(deviceId: string, credential: string, headers: Record<string, string> = {}) {
  return new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId, ...headers } });
}

async function connectHost(deviceId: string, credential: string) {
  const host = hostSocket(deviceId, credential);
  const hello = await receive(host);
  assert.equal(hello.op, "paired");
  assert.equal(hello.protocol, 1, "the dashboard tells hosts its bridge protocol");
  // Hosts report health as soon as they are accepted; viewers are refused until then.
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [], liveAccess: true }));
  await new Promise(r => setTimeout(r, 25));
  return host;
}

async function rejected(socket: WebSocket, status = /403/) {
  const [error] = await once(socket, "error", { signal: AbortSignal.timeout(3000) });
  assert.match(String(error), status);
}

async function pair(name = "Lab", cookie = owner) {
  fresh();
  const { code } = await issueCode(base, origin, cookie);
  const { deviceId, credential } = await redeem(ws, code, { name });
  assert.equal(load().devices.find(d => d.id === deviceId)?.name, name);
  return { host: await connectHost(deviceId, credential), id: deviceId as string, credential: credential as string, code };
}

async function refused(id: string, cookie: string, source = origin) {
  const socket = new WebSocket(ws + "/api/stream/" + id, { headers: { origin: source, cookie } });
  const [error] = await once(socket, "error", { signal: AbortSignal.timeout(3000) });
  assert.match(error.message, /403/);
}

async function open(host: WebSocket, id: string, cookie: string, access: string) {
  const socket = new WebSocket(ws + "/api/stream/" + id, { headers: { origin, cookie } });
  const message = receive(host);
  await once(socket, "open");
  const hello = receive(socket);
  socket.send(JSON.stringify({ access: "full", allowElevatedInput: true }));
  const start = await message;
  assert.equal(start.op, "start");
  assert.equal(start.access, access);
  const intro = await hello;
  assert.equal(intro.access, access);
  assert.equal(intro.sessionId, start.id);
  return Object.assign(socket, { sessionId: start.id });
}

test("pairing codes are single use, expire, bind one credential and are limited per address", { timeout: 15000 }, async () => {
  fresh();
  const stale = await issueCode(base, origin, owner);
  offset += 600001;
  fresh();
  await assert.rejects(redeem(ws, stale.code), { code: 4003 }, "an expired code pairs nothing");

  const { host, credential, code } = await pair("Lab");
  assert.equal(credential.length, 43);
  assert.ok(!readFileSync(file, "utf8").includes(credential), "only a hash of the credential is stored");
  await assert.rejects(redeem(ws, code), { code: 4003 }, "a redeemed code cannot be replayed");

  // Removal made outside the API (the reset CLI) also disconnects the host.
  const second = await pair("Second");
  const gone = once(second.host, "close");
  update(d => { d.devices = d.devices.filter(x => x.id !== second.id); });
  assert.equal((await gone)[0], 4401);

  // Wrong answers lock out the address that sent them, for ten minutes.
  offset += 600001;
  const { encodeCode } = await import("./pairing-code.ts");
  const forged = encodeCode({ origin, secret: Buffer.alloc(16, 7) });
  for (let i = 0; i < 9; i++) await assert.rejects(redeem(ws, forged), { code: 4003 });
  await assert.rejects(redeem(ws, forged), { code: 4003 });
  fresh();
  await assert.rejects(redeem(ws, (await issueCode(base, origin, owner)).code), { code: 1013 }, "even a right code waits");
  offset += 600001;
  const third = await pair("Third");
  third.host.terminate();
  host.terminate();

  // At most five computers redeem from one address at once.
  const waiting = await Promise.all([1, 2, 3, 4, 5].map(async () => { const s = new WebSocket(ws + "/api/enroll"); await once(s, "open"); return s; }));
  await rejected(new WebSocket(ws + "/api/enroll"), /429/);
  for (const w of waiting) w.terminate();
  offset += 600001;
});

test("browser sessions have opaque identifiers and can only revoke another browser of the same account", async () => {
  const second = createSession(load().revision, undefined, "", "Edge on Windows");
  const sessions = await (await api("/api/browsers")).json() as { id: string; current: boolean; client: string }[];
  const target = sessions.find(b => b.client === "Edge on Windows")!;
  assert.ok(target && !target.current);
  assert.ok(!JSON.stringify(sessions).includes(second));
  assert.ok(!Object.keys(load().sessions).includes(target.id));
  assert.equal((await api("/api/browsers/" + sessions.find(b => b.current)!.id, "DELETE")).status, 404);
  assert.equal((await api("/api/browsers/" + target.id, "DELETE")).status, 204);
  assert.equal((await api("/api/dashboard", "GET", undefined, "__Host-remote_session=" + second)).status, 401);
  assert.equal((await api("/api/browsers/" + target.id, "DELETE")).status, 404);
});

test("invitations make accounts, members stay isolated, and access expires and is revoked live", { timeout: 18000 }, async () => {
  const { host, id } = await pair("Lab");
  const { host: other, id: different } = await pair("Other");
  const organization = { group: "Lab devices", notes: "Private inventory", notify: true };
  const patch = (info: unknown) => api("/api/devices/" + id, "PATCH", { name: "Lab", organization: info });
  assert.equal((await patch({ ...organization, notes: "x".repeat(501) })).status, 400);
  assert.equal((await patch(organization)).status, 204);
  assert.deepEqual(load().devices.find(device => device.id === id)?.organization, organization);
  const invite = (access: string, delivery = "copy", hours = 1) =>
    api("/api/invitations", "POST", { deviceIds: [id], access, delivery, hours });
  assert.equal((await invite("")).status, 400);
  assert.equal((await invite("admin")).status, 400);
  assert.equal((await invite("user", "copy", -1)).status, 400);
  assert.equal((await invite("full")).status, 400, "Administrative access is never offered to a User");
  assert.equal((await api("/api/invitations", "POST", { deviceIds: [id], access: "view", delivery: "copy", email: "someone@example.test" })).status, 201, "an address is ignored: nothing is mailed");
  update(d => { d.grants = d.grants.filter(g => g.userId !== ""); });
  const { cookie: otherUser } = await invited({ deviceIds: [id], access: "view", hours: 12 }, "wrong");
  const approveFor = async (username: string) => assert.equal((await api("/api/invitations/" + load().grants.find(g => g.userId === idOf(username))!.id + "/approve", "POST", { userId: idOf(username) })).status, 204);
  await approveFor("wrong");
  const memberBrowsers = await (await api("/api/browsers", "GET", undefined, otherUser)).json() as { id: string }[];
  assert.equal(memberBrowsers.length, 1);
  assert.equal((await api("/api/browsers/" + memberBrowsers[0]!.id, "DELETE")).status, 404);
  for (const access of ["view", "user", "full"]) {
    const username = access + "-person";
    assert.equal((await invite(access, "email")).status, 400);
    const { token, cookie: signed } = await invited({ deviceIds: [id], access: access === "full" ? "user" : access }, username);
    assert.ok(token.length > 32 && !readFileSync(file, "utf8").includes(token));
    const grant = load().grants.find(g => g.userId === idOf(username))!;
    const accept = (cookie: string) => api("/api/invitations/accept", "POST", { token }, cookie);
    assert.equal((await accept("")).status, 401);
    assert.equal((await accept(otherUser)).status, 403, "the link was spent when the account was made");
    await refused(id, signed);
    assert.equal((await accept(signed)).status, 403);
    await refused(id, signed);
    assert.equal((await api("/api/invitations/" + grant.id + "/approve", "POST", { userId: idOf(username) })).status, 204);
    assert.equal(load().grants.find(g => g.id === grant.id)!.permissions?.elevated, false);
    assert.equal((await api("/api/invitations", "POST", {}, signed)).status, 404);
    assert.equal((await api("/api/auth/settings", "GET", undefined, signed)).status, 200);
    assert.equal((await api("/api/settings", "PUT", {}, signed)).status, 404);
    assert.equal((await api("/api/devices/" + different, "DELETE", undefined, signed)).status, 403);
    assert.equal((await api("/api/devices/" + id, "DELETE", undefined, signed)).status, 403);
    // Renaming and device settings are the owner's, whatever a member's access.
    assert.equal((await api("/api/devices/" + different, "PATCH", { name: "Other" }, signed)).status, 403);
    assert.equal((await api("/api/devices/" + id, "PATCH", { name: "Lab" }, signed)).status, 403);
    assert.ok(!(await (await api("/api/dashboard", "GET", undefined, signed)).text()).includes("Private inventory"));
    await refused(different, signed);
    const viewer = await open(host, id, signed, access === "full" ? "user" : access);
    const path = "/api/sessions/" + viewer.sessionId + "/access";
    assert.equal((await api(path, "POST", { level: "view" }, owner)).status, 403);
    assert.equal((await api(path, "POST", { level: "full" }, signed)).status, 403);
    if (access === "user") {
      for (const level of ["view", "user"]) {
        const hostChange = receive(host), viewerChange = receive(viewer);
        assert.equal((await api(path, "POST", { level }, signed)).status, 204);
        const change = await hostChange;
        assert.equal(change.op, "access");
        assert.equal(change.access, level);
        assert.equal(change.permissions.input, level === "user");
        assert.equal((await viewerChange).access, level);
      }
    }
    if (access !== "view") {
      for (const line of ["down 65", "move 100 200"]) {
        viewer.send(line);
        assert.equal((await receive(host)).line, line);
      }
    }
    const remove = async () => {
      update(d => { for (const s of Object.values(d.sessions)) if (!s.member) s.verifiedWith = "passkey"; });
      assert.equal((await api("/api/users/" + grant.userId, "DELETE", { confirm: username })).status, 204);
    };
    const closed = once(viewer, "close");
    const stopped = receive(host);
    // View Only: any input line ends the stream.
    if (access === "view") viewer.send("move 1 2");
    if (access === "user") viewer.send("attention");
    if (access === "full") await remove();
    assert.equal((await stopped).op, "stop");
    await closed;
    if (access !== "full") {
      const active = await open(host, id, signed, access === "full" ? "user" : access);
      const ended = once(active, "close");
      const stop = receive(host);
      if (access === "user") offset += 3600001;
      else await remove();
      assert.equal((await stop).op, "stop");
      await ended;
    }
    await refused(id, signed);
  }
  const username = "late";
  const { cookie: signed } = await invited({ deviceIds: [id], access: "user" }, username);
  offset += 3600001;
  assert.equal((await api("/api/invitations/" + load().grants.find(g => g.userId === idOf(username))!.id + "/approve", "POST", { userId: idOf(username) })).status, 204);
  const expires = load().members!.find(m => m.username === username)!.expiresAt!;
  assert.ok(expires > Date.now() + 3599000);
  update(d => { d.grants.find(g => g.userId === idOf(username))!.expiresAt = Date.now() - 1; });
  await refused(id, signed);
  for (const path of ["/guest/token", "/join/token", "/share/old", "/api/guest/token", "/api/share/old"]) {
    assert.equal((await api(path)).status, 410);
  }
  host.terminate();
  other.terminate();
});

test("only an owner with recent verification can raise their live session", async () => {
  const { host, id } = await pair("Step up");
  const viewer = await open(host, id, owner, "full");
  const path = "/api/sessions/" + viewer.sessionId + "/access";
  const change = (level: string) => fetch(base + path, { method: "POST", headers: { origin, cookie: owner,
    "content-type": "application/json" }, body: JSON.stringify({ level }) });
  update(d => { for (const s of Object.values(d.sessions)) delete s.verifiedAt; });
  const lower = receive(host), lowered = receive(viewer);
  assert.equal((await change("view")).status, 204);
  assert.equal((await lower).permissions.input, false);
  assert.equal((await lowered).access, "view");
  const denied = await change("full");
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { reverify?: boolean }).reverify, true);
  fresh();
  const raise = receive(host), raised = receive(viewer);
  assert.equal((await change("full")).status, 204);
  assert.equal((await raise).permissions.elevated, true);
  assert.equal((await raised).access, "full");
  viewer.terminate();
  host.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("several devices stream at once and input reaches only its own device", { timeout: 10000 }, async () => {
  const a = await pair("Desk A"), b = await pair("Desk B");
  const va = await open(a.host, a.id, owner, "full");
  const vb = await open(b.host, b.id, owner, "full");
  // A second connection joins the running stream as a viewer (sessions.ts): it gets the shared stream, View only.
  const joiner = new WebSocket(ws + "/api/stream/" + a.id, { headers: { origin, cookie: owner } });
  await once(joiner, "open");
  const joined = receive(joiner);
  joiner.send(JSON.stringify({ access: "full" }));
  const intro = await joined;
  assert.equal(intro.shared, true, "joins, not refused");
  assert.equal(intro.access, "view", "the control seat is taken");
  assert.equal(intro.permissions.input, false);
  // Its input never reaches the host: only the controller's does.
  joiner.send("move 1 1");
  const toB = receive(b.host);
  vb.send("move 10 20");
  assert.equal((await toB).line, "move 10 20");
  const toA = receive(a.host);
  va.send("move 30 40");
  assert.equal((await toA).line, "move 30 40");
  // The host dropping ends its viewer with a code the browser reconnects after.
  const offline = once(va, "close"), viewerOffline = once(joiner, "close");
  a.host.terminate();
  assert.equal((await offline)[0], 4012);
  assert.equal((await viewerOffline)[0], 4012, "the viewer too");
  for (const s of [vb, b.host]) s.terminate();
  for (const id of [a.id, b.id]) await api("/api/devices/" + id, "DELETE");
});

test("touch lines from a viewer end the stream like any other refused input", { timeout: 10000 }, async () => {
  const device = await pair("Touch");
  device.host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [], nativeTouch: true }));
  await new Promise(r => setTimeout(r, 50));
  const viewer = new WebSocket(ws + "/api/stream/" + device.id, { headers: { origin, cookie: owner } });
  await once(viewer, "open");
  const hello = receive(viewer);
  const started = receive(device.host);
  viewer.send(JSON.stringify({ access: "full", allowElevatedInput: true }));
  assert.equal((await started).op, "start");
  assert.equal("nativeTouch" in await hello, false);
  const stopped = receive(device.host);
  viewer.send("touch down 0 5000 5000");
  assert.equal((await stopped).op, "stop");
  for (const s of [viewer, device.host]) s.terminate();
  await api("/api/devices/" + device.id, "DELETE");
});

const engineStats = { version: 1, displayId: 0, windowMs: 1000, captured: 60, encoded: 61, capturedFps: 60, encodedFps: 61,
  captureMissed: null, captureDuplicates: 0, captureTimeouts: 2, encodedRepeats: 1, preEncodeDrops: 0, cadenceSkips: 0,
  encoderDrops: 0, encoderQueueOverflows: 1, encoderQueueDepth: 0, encodeSamples: 61, encodeMsAvg: 2.5, encodeMsP95: 4, hostInputToEncodeMs: 18.5 };
const statsRecord = (id: string, body: unknown) =>
  Buffer.concat([Buffer.from(id, "hex"), Buffer.from([5]), Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);

test("the owner's stats overlay polls the engine at most about once a second and gets only known fields", { timeout: 10000 }, async () => {
  const { host, id } = await pair("Stats");
  const viewer = await open(host, id, owner, "full");
  const asked = receive(host);
  viewer.send("stats");
  const request = await asked;
  assert.deepEqual(request, { op: "stats", id: request.id });
  const next = receive(host);
  viewer.send("stats");
  viewer.send("move 1 2");
  assert.equal((await next).line, "move 1 2", "a second poll within the second is dropped, not an error");
  const shown = receive(viewer);
  host.send(statsRecord(request.id, "{not json"));
  host.send(statsRecord(request.id, { ...engineStats, version: 2 }));
  host.send(statsRecord(request.id, { ...engineStats, path: "C:\\secret" }));
  const { engineStats: got } = await shown;
  assert.deepEqual(got, engineStats, "malformed and unknown reports are dropped, unknown fields removed");
  // The viewer runs the relayed message through the same reader (stream.ts): what the server sends must pass it.
  assert.deepEqual(readEngineStats(got), engineStats, "the relayed report is still a version 1 report to the viewer");
  // An oversized record goes nowhere; the stream carries on.
  const after = receive(viewer);
  host.send(statsRecord(request.id, { ...engineStats, pad: "x".repeat(4096) }));
  host.send(Buffer.concat([Buffer.from(request.id, "hex"), Buffer.from([4, 0, 0, 0, 0])]));
  assert.deepEqual(await after, { displayId: 0 });
  for (const s of [viewer, host]) s.terminate();
  await api("/api/devices/" + id, "DELETE");
});

test("the heartbeat keeps answering hosts and viewers and closes silent ones", { timeout: 10000 }, async () => {
  // Regression: sockets accepted by handleUpgrade were never marked alive, so every host and stream
  // was cut at the first heartbeat.
  const a = await pair("Steady");
  const viewer = await open(a.host, a.id, owner, "full");
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(a.host.readyState, WebSocket.OPEN);
  assert.equal(viewer.readyState, WebSocket.OPEN);
  const listed = await (await api("/api/dashboard", "GET", undefined)).json() as { devices: { id: string; status: string }[] };
  assert.equal(listed.devices.find(d => d.id === a.id)?.status, "connected");
  const toHost = receive(a.host);
  viewer.send("move 1 2");
  assert.equal((await toHost).line, "move 1 2");
  viewer.terminate();
  a.host.terminate();
  const b = await pair("Silent");
  b.host.terminate();
  const silent = new WebSocket(ws + "/api/host", { autoPong: false, headers: { authorization: "Bearer " + b.credential, "x-remote-device": b.id } });
  assert.equal((await receive(silent)).op, "paired");
  const [code] = await once(silent, "close", { signal: AbortSignal.timeout(3000) });
  assert.equal(code, 1006, "a host that stops answering pings is dropped");
  for (const id of [a.id, b.id]) await api("/api/devices/" + id, "DELETE");
});

test("audit regressions: explicit revocation, socket cleanup, enroll slots and unspent codes", { timeout: 10000 }, async () => {
  // Only a refused credential on a dashboard with an owner tells the host app to forget it.
  const removed = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + "x".repeat(43), "x-remote-device": "e".repeat(32) } });
  const [, response] = await once(removed, "unexpected-response", { signal: AbortSignal.timeout(3000) });
  assert.equal(response.statusCode, 401);
  assert.equal(response.headers["x-remote-credential"], "revoked");
  response.destroy();

  // A refused upgrade is closed by the server even when the client never closes its side.
  // Measured on a server of its own, so other tests' connections cannot hide a held socket.
  const fresh = createApp().listen(0, "127.0.0.1");
  await once(fresh, "listening");
  const freshPort = (fresh.address() as { port: number }).port;
  const connections = () => new Promise<number>(resolve => fresh.getConnections((_e, n) => resolve(n)));
  const open: ReturnType<typeof connect>[] = [];
  const raw = (path: string, key = "dGhlIHNhbXBsZSBub25jZQ==", port = Number(new URL(base).port)) => new Promise<string>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    open.push(socket);
    let reply = "";
    socket.on("data", d => { reply += d; });
    socket.on("error", () => {});
    socket.on("end", () => resolve(reply));
    socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`);
    setTimeout(() => reject(new Error("no reply")), 3000).unref();
  });
  try {
    for (let i = 0; i < 5; i++) assert.match(await raw("/api/host", undefined, freshPort), /^HTTP\/1.1 401/);
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(await connections(), 0, "the server destroyed every refused socket");
  } finally {
    // Cleaned up even when the check fails, so a regression fails the run instead of hanging it.
    for (const socket of open.splice(0)) socket.destroy();
    fresh.closeAllConnections();
    fresh.close();
  }

  // Handshakes ws refuses give their enroll slot back, so they cannot lock pairing out.
  for (let i = 0; i < 6; i++) assert.match(await raw("/api/enroll", "bad"), /^HTTP\/1.1 400/);
  update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  const { code } = await issueCode(base, origin, owner);
  const { deviceId } = await redeem(ws, code, { name: "After bad handshakes" });
  await api("/api/devices/" + deviceId, "DELETE");
  for (const socket of open) socket.destroy();
});

test("the owner can save every global setting the dashboard sends", async () => {
  // Regression: a default with no settings field made every save of the global settings fail.
  const { defaultGlobalSettings } = await import("../src/lib/types.ts");
  const res = await api("/api/settings", "PUT", { ...defaultGlobalSettings });
  assert.equal(res.status, 204, await res.text());
});

test("a dashboard without an owner tells hosts to retry, not to forget their credential", { timeout: 8000 }, async () => {
  const { host, id } = await pair("Kept");
  const closed = once(host, "close");
  let saved: ReturnType<typeof load> | undefined;
  update(d => { saved = structuredClone(d); d.owner = null; d.devices = []; });
  assert.equal((await closed)[0], 1012);
  update(d => { Object.assign(d, saved); });
  await api("/api/devices/" + id, "DELETE");
});

test("engine boundary rejects injected, binary-equivalent and elevated commands", () => {
  for (const line of ["move -1 0", "up 91\nattention", "press 8", "attention", "paste text", "power", "input", "down 500"]) {
    assert.equal(allowedInput("user", line), false);
  }
  assert.equal(allowedInput("view", "wheel 120"), false);
  assert.equal(allowedInput("full", "attention"), true);
  // Touchscreen input was removed: no touch line crosses the boundary.
  for (const line of ["touch down 0 0 0", "touch move 9 10000 10000 1024", "touch up 3 5000 5000", "touch cancel 1 1 1 0", "touch down 10 0 0", "touch down -1 0 0", "touch hover 0 0 0", "touch down 0 10001 0", "touch down 0 0 -1",
    "touch down 0 0 0 1025", "touch down 0 0 0 1 2", "touch down 0 0.5 0", "touch down 0 0", "touch down 0 0 0 ", "touch down 0 0 0\nattention", "touch 5"]) {
    assert.equal(allowedInput("user", line), false, line);
  }
  const result = streamConfig({ max_allowed_frame_rate: 30 }, { video_codec: "h264" }, {
    stream_resolution: "custom", stream_custom_width: 1280, stream_custom_height: 720, stream_fps: 60,
    stream_bitrate_auto: false, stream_bitrate: 5000, codec: "untrusted", mute_host_audio: true,
  }, "user");
  assert.match(result.config, /^1280 720 30 5000 1 1 -1 h264 0 0 0 all /);
  assert.equal(result.config.split(" ").length, 25);
  // Both sides of a custom size reach the stream request, whatever the shape, and a common size is the same thing.
  const size = (viewer: Record<string, unknown>) => streamConfig({}, {}, { screenWidth: 1920, screenHeight: 1080, ...viewer }, "full").config.split(" ").slice(0, 2).join("x");
  for (const [w, h] of [[1000, 900], [800, 1200], [2560, 1080], [3840, 2160], [360, 4096]])
    assert.equal(size({ stream_resolution: "custom", stream_custom_width: w, stream_custom_height: h }), `${w}x${h}`);
  assert.equal(size({ stream_resolution: "2560x1440" }), "2560x1440");
  assert.equal(size({ stream_resolution: "custom", stream_custom_width: 1280, stream_custom_height: 100 }), "1280x360", "an out of range height is pinned, never dropped");
  assert.equal(size({ stream_resolution: "device", screenWidth: 1728, screenHeight: 1117 }), "1728x1116");
  const tuned = streamConfig({}, { audio_source: "app:a b.exe", native_tuning: "preset=3,vbv=2" }, {}, "full").config.split(" ");
  assert.equal(tuned[11], "all");
  assert.equal(tuned[10], "0", "Full Access leaves the computer's sound on by default");
  assert.equal(streamConfig({}, { mute_host_audio: true }, {}, "full").config.split(" ")[10], "1");
  assert.equal(streamConfig({}, { mute_host_audio: true }, {}, "user").config.split(" ")[10], "0");
  assert.deepEqual(tuned.slice(18), ["-1", "3", "0", "2", "0", "0", "0"]);
  for (const bad of ["preset=9", "gpu=1,gpu=2", "rc=cbr", "preset=3 x"]) assert.throws(() => encoderTuning(bad));
  for (const bad of ["100x100", "1920x1080x1", "-1"]) assert.throws(() => resolutionLimit(bad));
  assert.deepEqual(resolutionLimit("1921x0"), [1920, 0]);
});

test("an invitation link makes one account and the person waits for explicit approval", async () => {
  const { host, id, credential } = await pair("Studio");
  const username = "recipient";
  // A link is made for no one in particular: the first account made from it claims it, and the link is spent.
  assert.equal((await api("/api/invitations", "POST", { deviceIds: [id], access: "view", delivery: "copy" })).status, 201);
  assert.equal(load().grants.at(-1)!.userId, "");
  assert.equal((await api("/api/invitations/" + load().grants.at(-1)!.id, "DELETE")).status, 204);
  const { token, cookie: signed } = await invited({ deviceIds: [id], access: "view", hours: 2 }, username);
  const grant = load().grants.at(-1)!;
  assert.equal(grant.userId, idOf(username));
  assert.ok(!grant.digest && grant.pendingApproval && !grant.accepted);
  await refused(id, signed);
  assert.equal((await api("/api/invitations/accept", "POST", { token }, signed)).status, 403);
  const approve = "/api/invitations/" + grant.id + "/approve";
  assert.equal((await api(approve, "POST", { userId: idOf(username) }, signed)).status, 403, "a person waiting for approval cannot approve themselves");
  assert.equal((await api(approve, "POST", { userId: "other" })).status, 403);
  assert.equal((await api(approve, "POST", { userId: idOf(username) })).status, 204);
  assert.equal((await api(approve, "POST", { userId: idOf(username) })).status, 403);
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, cpu: 24, memory: 55, uptime: 100,
    monitors: [{ id: 0, name: "First" }, { id: 1, name: "Second" }] }));
  const viewer = await open(host, id, signed, "view");
  const ack = receiveStream(viewer), change = receive(host);
  viewer.send("display 1");
  const forwarded = await change;
  assert.equal(forwarded.line, "display 1");
  host.send(Buffer.concat([Buffer.from(forwarded.id, "hex"), Buffer.from([4, 0, 0, 0, 1])]));
  assert.equal((await ack).displayId, 1);
  // Engine statistics are the owner's, like a host's encoders and load: a member's poll goes nowhere, and a record
  // that reaches the dashboard anyway is not passed on.
  const nextLine = receive(host), shown = receiveStream(viewer);
  viewer.send("stats");
  await new Promise(r => setTimeout(r, 550));
  viewer.send("display 0");
  assert.equal((await nextLine).line, "display 0");
  host.send(statsRecord(forwarded.id, engineStats));
  host.send(Buffer.concat([Buffer.from(forwarded.id, "hex"), Buffer.from([4, 0, 0, 0, 0])]));
  assert.deepEqual(await shown, { displayId: 0 });
  const snapshot = async (cookie = owner) => (await api("/api/dashboard", "GET", undefined, cookie)).json() as Promise<{
    sessions: {id: string}[]; events: {tag: string}[]; users: {you?: boolean}[]; history: {id: string; result: string; ended: string}[];
    devices: {id: string; health?: {cpu?: number}}[];
  }>;
  const current = await snapshot();
  assert.ok(current.users[0]?.you);
  assert.equal(current.devices.find(x => x.id === id)?.health?.cpu, 24);
  const session = (await snapshot(signed)).sessions[0]!;
  const closed = once(viewer, "close");
  assert.equal((await api("/api/sessions/" + session.id, "DELETE")).status, 204);
  assert.equal((await closed)[0], 4001);
  const after = await snapshot();
  const ended = after.history.find(h => h.id === session.id)!;
  assert.ok(ended.ended && ended.result === "Ended by administrator");
  for (const tag of ["Sign-in", "Invite", "Pairing", "User", "Session", "Device"]) assert.ok(after.events.some(e => e.tag === tag));
  const own = (await snapshot(signed)).events as { tag: string; text: string }[];
  assert.ok(own.every(e => ["Sign-in", "Invite", "User"].includes(e.tag)), "what happened to their own account, and nothing of the device's");
  for (const secret of [token, credential, signed]) assert.ok(!JSON.stringify(after.events).includes(secret));
  const late = await api("/api/invitations", "POST", { deviceIds: [id], access: "view", delivery: "copy" });
  const expired = new URL((await late.json() as { url: string }).url).hash.slice(1);
  update(d => { d.grants.at(-1)!.inviteUntil = Date.now() - 1; });
  assert.equal((await api("/api/member/register", "POST", { token: expired, name: "Late", username: "too-late", password: PASSWORD }, "")).status, 403);
  const gone = once(host, "close");
  host.send("unpair");
  assert.equal((await gone)[0], 4401);
  await refused(id, signed);
  await rejected(hostSocket(id, credential), /401/);
  assert.ok((await snapshot()).history.some(h => h.id === session.id));
});

test("display edits require known targets, valid modes and a virtual display for removal", async () => {
  const { host, id } = await pair("Layout");
  const screen = { id: 7, virtualized: false, x: 0, y: 0, width: 1920, height: 1080, hz: 60, rotation: 0 };
  const virtual = { ...screen, id: 8, virtualized: true, x: 1920 };
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [{ id: 0, name: "A" }],
    virtualDisplay: { state: "off", modes: [], screens: [screen, virtual] } }));
  await new Promise(r => setTimeout(r, 25));
  const viewer = await open(host, id, owner, "full");
  let next = receive(host);
  const arrange = (changes: object) => "virtual edit " + JSON.stringify({ arrange: [{ ...screen, ...changes }] });
  const resize = (changes: object) => "virtual edit " + JSON.stringify({ arrange: [{ ...virtual, ...changes }] });
  viewer.send('virtual edit {"remove":7}');
  viewer.send(arrange({ virtualized: true }));
  viewer.send(arrange({ rotation: 1 }));
  viewer.send(arrange({ hz: 1001 }));
  // A virtual display is remade only inside the driver's bounds, 480 to 4096 pixels on a side.
  viewer.send(resize({ width: 16384, height: 16384 }));
  viewer.send(resize({ width: 400, height: 300 }));
  viewer.send(resize({ width: 4097, height: 2160 }));
  viewer.send(arrange({ width: 1713, hz: 89 }));
  assert.equal((await next).line, arrange({ width: 1713, hz: 89 }));
  await new Promise(r => setTimeout(r, 2100));
  next = receive(host);
  viewer.send(resize({ width: 4096, height: 480 }));
  assert.equal((await next).line, resize({ width: 4096, height: 480 }));
  viewer.close();
  host.close();
});

test("the owner may switch a host's virtual display, only to a mode it offers and not too often", async () => {
  const { host, id } = await pair("Virtual");
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [{ id: 0, name: "A" }, { id: 1, name: "B" }],
    virtualDisplay: { state: "off", savedMode: "1920x1080@60", modes: ["1920x1080@60", "2560x1440@120"] } }));
  await new Promise(r => setTimeout(r, 25));
  const viewer = await open(host, id, owner, "full");
  let next = receive(host);
  viewer.send("virtual on 3840x2160@144"); // not offered: dropped
  viewer.send("virtual install"); // not a request: input denied would end the stream, so it must be dropped first
  viewer.send("virtual on 2560x1440@120");
  assert.deepEqual((await next).line, "virtual on 2560x1440@120");
  next = receive(host);
  viewer.send("virtual off"); // within two seconds of the last: dropped
  viewer.send("display 1");
  assert.equal((await next).line, "display 1");
  // A host that stops offering it (its opt-in, the lock) takes the switch away at once.
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 2, monitors: [{ id: 0, name: "A" }] }));
  await new Promise(r => setTimeout(r, 2100));
  next = receive(host);
  viewer.send("virtual off");
  viewer.send("display 0");
  assert.equal((await next).line, "display 0");
  viewer.close();
  host.close();
});

test("the server drops driver restart requests even if an older host offers them", async () => {
  const { host, id } = await pair("Driver");
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [{ id: 0, name: "A" }],
    virtualDisplay: { state: "unavailable", modes: [], screens: [], driver: "failed", restart: true } }));
  await new Promise(r => setTimeout(r, 25));
  const viewer = await open(host, id, owner, "full");
  const next = receive(host);
  viewer.send("virtual restart");
  viewer.send("virtual restart now");
  viewer.send('virtual edit "add"');
  viewer.send("display 0");
  assert.equal((await next).line, "display 0");
  viewer.close();
  host.close();
});

test("users list one row per person, the owner for everyone, and real host and viewer details", async () => {
  const first = await pair("Desk"), second = await pair("Den");
  const username = "grouped";
  seedAccount(username, [{ id: "grouped0", deviceId: first.id, access: "user" }, { id: "grouped1", deviceId: second.id, access: "view" }]);
  const signed = await member(username);
  type Row = { id: string; name: string; username?: string; methods?: string; you?: boolean; role: string; lastActive?: string;
    status?: string; grants?: { id: string; device?: string; access: string; status: string }[] };
  type Snapshot = { users: Row[]; devices: { id: string; os: string; host: string; health?: { uptime: number; engineUptime?: number; appUptime?: number } }[];
    sessions: { client: string; ip: string; deviceId: string }[]; history: { id: string; client: string }[] };
  const snapshot = async (cookie = owner) => (await api("/api/dashboard", "GET", undefined, cookie)).json() as Promise<Snapshot>;

  const all = await snapshot();
  assert.ok(all.users[0]!.you && all.users[0]!.username && all.users[0]!.methods !== undefined);
  const rows = all.users.filter(u => u.username === username);
  assert.equal(rows.length, 1, "one row however many devices");
  assert.deepEqual(rows[0]!.grants!.map(g => [g.device, g.access, g.status]), [["Desk", "user", "Active"], ["Den", "view", "Active"]]);
  assert.ok(Number.isFinite(Date.parse(rows[0]!.lastActive!)), "last sign-in time, not a fixed label");

  const mine = await snapshot(signed);
  assert.deepEqual(mine.users[0], { id: "owner", accountId: "owner", primaryOwner: true, name: "Owner", initials: "O", username: "owner", role: "Owner", you: false, status: "Active", owns: [], grants: [] }, "the owner without private fields");
  assert.deepEqual(mine.users.slice(1).map(u => [u.username, u.you, u.grants?.length]), [[username, true, 2]]);

  // Nothing is invented before the host reports it.
  assert.deepEqual([all.devices.find(x => x.id === first.id)!.os, all.devices.find(x => x.id === first.id)!.host], ["", ""]);
  first.host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 900, engineUptime: 60, appUptime: 120, os: "Windows 11 Pro 24H2",
    version: "0.1.0", monitors: [] }));
  second.host.send(JSON.stringify({ op: "health", enabled: false, uptime: 900, engineUptime: 60, os: "x".repeat(101), monitors: [] }));
  const viewer = new WebSocket(ws + "/api/stream/" + first.id, { headers: { origin, cookie: signed,
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0" } });
  const start = receive(first.host);
  await once(viewer, "open");
  viewer.send("{}");
  assert.equal((await start).op, "start");
  const live = await snapshot();
  const desk = live.devices.find(x => x.id === first.id)!, den = live.devices.find(x => x.id === second.id)!;
  assert.deepEqual([desk.os, desk.host, desk.health?.uptime, desk.health?.engineUptime, desk.health?.appUptime],
    ["Windows 11 Pro 24H2", "Remote 0.1.0", 900, 60, 120]);
  assert.deepEqual([den.os, den.host, den.health?.engineUptime], ["", "", undefined], "oversized or stopped values are dropped");
  // An earlier test's session may still be closing, so look for this device's.
  const session = live.sessions.find(x => x.deviceId === first.id)!;
  assert.equal(session.client, "Edge on Windows");
  assert.match(session.ip, /127\.0\.0\.1/);
  const closed = once(viewer, "close");
  viewer.close();
  await closed;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok((await snapshot()).history.some(h => h.client === "Edge on Windows"));
  for (const { host } of [first, second]) host.close();
});

test("sign-in answers alike for known and unknown usernames", async () => {
  const { host, id } = await pair("Uniform");
  const { cookie } = await invited({ deviceIds: [id], access: "view" }, "uniform");
  void cookie;
  try {
    const ask = (username: string, password: string) => api("/api/auth/login/password", "POST", { username, password }, "");
    const [known, unknown] = [await ask("uniform", "wrong password here"), await ask("nobody-here", "wrong password here")];
    assert.deepEqual([known.status, await known.json()], [unknown.status, await unknown.json()]);
    assert.equal(known.status, 401);
    assert.equal((await ask("uniform", PASSWORD)).status, 200);
  } finally {
    update(d => { const gone = d.members?.find(m => m.username === "uniform")?.id; d.grants = d.grants.filter(g => g.userId !== gone); d.members = d.members?.filter(m => m.id !== gone); });
    host.terminate();
    await api("/api/devices/" + id, "DELETE");
  }
});

test("only admins check for updates or set the channel", async (t) => {
  const realFetch = globalThis.fetch;
  const github = t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) =>
    String(input).startsWith("https://api.github.com/") ? Promise.resolve(Response.json([])) : realFetch(input, init));
  const toGitHub = () => github.mock.calls.filter(call => String(call.arguments[0]).startsWith("https://api.github.com/")).length;
  const { host, id } = await pair("Updates");
  const username = "updates";
  seedAccount(username, [{ id: "updates", deviceId: id, access: "full" }]);
  try {
    const signed = await member(username);
    assert.equal((await api("/api/update", "GET", undefined, signed)).status, 404);
    assert.equal((await api("/api/update/check", "POST", {}, signed)).status, 404);
    assert.equal((await api("/api/update/channel", "PUT", { channel: "dev" }, signed)).status, 404);
    assert.equal(load().updateChannel, undefined, "a member can't choose the channel");
    const owned = await api("/api/update");
    assert.equal(owned.status, 200);
    const check = await owned.json() as { releases: unknown[]; buildChannel: string; channel: string };
    assert.ok(Array.isArray(check.releases));
    assert.equal((await api("/api/update/check", "POST", {})).status, 200);
    // A development build (tests run without a build stamp) never asks GitHub; a stamped build does.
    if (check.buildChannel === "development") assert.equal(toGitHub(), 0);
    else assert.ok(toGitHub() >= 1);
    assert.equal((await api("/api/update/channel", "PUT", { channel: "nightly" })).status, 400);
    const chosen = await api("/api/update/channel", "PUT", { channel: "dev" });
    assert.equal(chosen.status, 200);
    assert.equal((await chosen.json() as { channel: string }).channel, "dev");
    assert.equal(load().updateChannel, "dev");
  } finally {
    update(d => { d.grants = d.grants.filter(g => g.id !== "updates"); delete d.updateChannel; });
    host.terminate();
    await api("/api/devices/" + id, "DELETE");
  }
});
