// Add device: pairing codes, the enrollment that redeems them, temporary devices and "Ask me before each connection".
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const dir = mkdtempSync(join(tmpdir(), "remote-pairing-"));
const origin = "http://localhost:5173";
const authFile = join(dir, "auth.json");
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: authFile, REMOTE_TEST_CONSENT_MS: "1500" });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { decodeCode, encodeCode, pinnable, CODE_PREFIX, MAX_CODE_LENGTH } = await import("./pairing-code.ts");
const { issueCode, redeem, pairDevice } = await import("./pair-for-tests.ts");
const { records } = await import("./activity.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id: "b".repeat(32), name: "Shared", type: "desktop", ownerId: "owner", settings: {} } as never);
  (d.members ??= []).push({ id: "member", username: "member", name: "Member", createdAt: new Date().toISOString() },
    { id: "admin", username: "admin", name: "Admin", role: "Admin", createdAt: new Date().toISOString() });
  d.grants.push({ id: "member", userId: "member", deviceId: "b".repeat(32), access: "user", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true },
    { id: "admin", userId: "admin", deviceId: "b".repeat(32), access: "full", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true });
});
const owner = "__Host-remote_session=" + createSession(load().revision);
const member = "__Host-remote_session=" + memberSession("member");
const admin = "__Host-remote_session=" + memberSession("admin");
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

after(() => {
  Date.now = realNow;
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

const verify = (when: number | undefined = Date.now()) => update(d => { for (const s of Object.values(d.sessions)) s.verifiedAt = when; });
const call = (path: string, method: string, body?: object, cookie = owner) =>
  fetch(base + path, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
const status = async (id: string, cookie = owner) => (await (await call("/api/devices/codes/" + id, "GET", undefined, cookie)).json() as { status: string; deviceId?: string });
const journal = () => records("owner").events.map(e => e.text);

async function receive(socket: WebSocket) {
  const [payload] = await once(socket, "message", { signal: AbortSignal.timeout(3000) });
  return JSON.parse(payload.toString());
}

async function connect(deviceId: string, credential: string, health: object = {}) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
  assert.equal((await receive(host)).op, "paired");
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [{ id: 0, name: "One" }], liveAccess: true,
    localAllow: { input: true, elevated: false, displays: true, audio: true }, ...health }));
  await new Promise(r => setTimeout(r, 30));
  return host;
}

test("a code holds the version, origin, secret and pin, and any change to it is refused", () => {
  const secret = randomBytes(16), pin = createHash("sha256").update("key").digest("base64url");
  const plain = encodeCode({ origin: "https://remote.example.com", secret });
  assert.ok(plain.startsWith(CODE_PREFIX));
  assert.match(plain, /^RMT1-[A-Za-z0-9_-]+$/, "safe to paste and to put in a link");
  assert.deepEqual(decodeCode(plain), { origin: "https://remote.example.com", secret, pin: undefined });
  const pinned = encodeCode({ origin: "https://192.168.1.20:8443", secret, pin });
  assert.deepEqual(decodeCode(pinned), { origin: "https://192.168.1.20:8443", secret, pin });
  // Every single changed character is caught by the check bytes, so a mistyped code never names another address.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (let i = CODE_PREFIX.length; i < pinned.length; i++) {
    const other = alphabet[(alphabet.indexOf(pinned[i]!) + 1) % 64]!;
    assert.equal(decodeCode(pinned.slice(0, i) + other + pinned.slice(i + 1)), undefined, "changed at " + i);
  }
  for (const bad of ["", "RMT1-", "RMT2-" + plain.slice(5), "rmt1-" + plain.slice(5), plain.slice(0, -1), plain + "A", " " + plain, plain + "\n",
    plain.replace("-", ":"), "RMT1-" + "A".repeat(MAX_CODE_LENGTH), "RMT1-" + plain.slice(5) + "=",
    encodeCode({ origin: "x", secret }).slice(0, 12)]) {
    assert.equal(decodeCode(bad), undefined, JSON.stringify(bad));
  }
  // Unknown flag bits are refused, whatever the check bytes say.
  const body = Buffer.concat([Buffer.from([2]), secret, Buffer.from("https://a")]);
  const forged = "RMT1-" + Buffer.concat([body, createHash("sha256").update(body).digest().subarray(0, 4)]).toString("base64url");
  assert.equal(decodeCode(forged), undefined);
  assert.throws(() => encodeCode({ origin: "https://a b", secret }));
  assert.throws(() => encodeCode({ origin: "https://a", secret: randomBytes(8) }));
  // Pins only for origins on this network, as Remote Connect decides (tls.rs pinnable).
  for (const yes of ["https://192.168.1.20:8443", "https://10.0.0.1", "https://100.64.0.1", "https://[fd00::1]", "https://nas", "https://box.local", "https://x.home.arpa"])
    assert.ok(pinnable(yes), yes);
  for (const no of ["http://192.168.1.20", "https://remote.example.com", "https://8.8.8.8", "https://[2001:db8::1]", "https://100.128.0.1"])
    assert.ok(!pinnable(no), no);
});

test("the Owner gets a code after a recent sign-in; it carries this dashboard's address and is never saved", async () => {
  verify(Date.now() - 24 * 3600_000);
  const stale = await call("/api/devices/codes", "POST", {});
  assert.equal(stale.status, 403);
  assert.equal((await stale.json() as { reverify?: boolean }).reverify, true);
  verify();
  const issued = await issueCode(base, origin, owner);
  assert.equal(issued.expiresIn, 600, "ten minutes");
  assert.equal(issued.link, "remote-host://pair?k=" + issued.code);
  assert.equal(issued.pinned, false, "no certificate of its own here, so Windows trust is needed");
  const parts = decodeCode(issued.code)!;
  assert.equal(parts.origin, origin);
  assert.equal(parts.pin, undefined);
  const secret = parts.secret.toString("base64url");
  assert.ok(!readFileSync(authFile, "utf8").includes(secret) && !readFileSync(authFile, "utf8").includes(issued.code));
  assert.ok(journal().includes("Pairing code created"));
  assert.ok(!JSON.stringify(records("owner")).includes(secret), "the journal never holds the secret");
  assert.equal((await call("/api/devices/codes/" + issued.id, "DELETE")).status, 204);
});

test("a code pairs once, for the account that issued it, and its dialog sees the result", async () => {
  verify();
  const issued = await issueCode(base, origin, owner);
  assert.equal((await status(issued.id)).status, "waiting");
  const { deviceId, credential, expiresAt } = await redeem(ws, issued.code, { name: "Workshop PC", type: "laptop" });
  assert.match(credential, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(expiresAt, undefined, "permanent unless chosen");
  const device = load().devices.find(d => d.id === deviceId)!;
  assert.deepEqual([device.name, device.type, device.ownerId, device.expiresAt], ["Workshop PC", "laptop", "owner", undefined]);
  assert.deepEqual(await status(issued.id), { status: "added", deviceId });
  await assert.rejects(redeem(ws, issued.code), { code: 4003 }, "once");
  // Someone else's code is not even visible.
  assert.equal((await status(issued.id, admin)).status, "expired");
  const listed = await (await call("/api/dashboard", "GET")).json() as { devices: { id: string; owns: boolean; owner: object; expiresAt: string | null }[]; mayAddDevices: boolean };
  const row = listed.devices.find(d => d.id === deviceId)!;
  assert.deepEqual([row.owns, row.owner, row.expiresAt], [true, { id: "owner", name: "Owner" }, null]);
  assert.ok(!("ownerId" in row));
  assert.equal(listed.mayAddDevices, true);
});

test("a code expires after ten minutes, can be withdrawn, and a new one replaces the last", async () => {
  verify();
  const first = await issueCode(base, origin, owner);
  const second = await issueCode(base, origin, owner);
  await assert.rejects(redeem(ws, first.code), { code: 4003 }, "replaced");
  assert.equal((await call("/api/devices/codes/" + second.id, "DELETE")).status, 204);
  await assert.rejects(redeem(ws, second.code), { code: 4003 }, "withdrawn");
  const third = await issueCode(base, origin, owner);
  offset += 600_001;
  assert.equal((await status(third.id)).status, "expired");
  await assert.rejects(redeem(ws, third.code), { code: 4003 }, "expired");
  offset += 600_001; // the failures above age out
});

test("a Remote Connect from before pairing codes is told to update, and nothing is paired", async () => {
  const socket = new WebSocket(ws + "/api/enroll");
  await once(socket, "open");
  const closed = once(socket, "close");
  socket.send(JSON.stringify({ op: "enroll", name: "Old", type: "desktop" }));
  const [code, reason] = await closed;
  assert.equal(code, 4426);
  assert.match(String(reason), /Update Remote Connect/);
  // Old shapes of the hello, including support redemption, are refused the same way.
  for (const hello of [{ op: "enroll", code: "K7QM2XPA4R" }, { op: "enroll", pinned: true }, { op: "enroll", support: true, code: "x" }]) {
    const old = new WebSocket(ws + "/api/enroll");
    await once(old, "open");
    const gone = once(old, "close");
    old.send(JSON.stringify(hello));
    assert.equal((await gone)[0], 4426);
  }
  // A browser can't open the enrollment at all.
  const browser = new WebSocket(ws + "/api/enroll", { headers: { origin } });
  const [error] = await once(browser, "error");
  assert.match(String(error), /403/);
});

test("Admins add devices while the Owner's policy allows it; Users never do", async () => {
  verify();
  assert.equal((await call("/api/devices/codes", "POST", {}, member)).status, 404, "Users never reach Add device");
  const issued = await issueCode(base, origin, admin);
  // Only the Owner changes the policy.
  assert.equal((await call("/api/policies", "PUT", { adminsAddDevices: false }, admin)).status, 403);
  assert.equal((await call("/api/policies", "PUT", { adminsAddDevices: false })).status, 204);
  assert.ok(journal().includes("Only the Owner can add devices"));
  await assert.rejects(redeem(ws, issued.code), { code: 4003 }, "an Admin's waiting code is withdrawn with the policy");
  assert.equal((await call("/api/devices/codes", "POST", {}, admin)).status, 403);
  // Widening it again needs a recent sign-in.
  verify(Date.now() - 24 * 3600_000);
  assert.equal((await call("/api/policies", "PUT", { adminsAddDevices: true })).status, 403);
  verify();
  assert.equal((await call("/api/policies", "PUT", { adminsAddDevices: true })).status, 204);
  const again = await issueCode(base, origin, admin);
  const { deviceId } = await redeem(ws, again.code, { name: "Admin's" });
  assert.equal(load().devices.find(d => d.id === deviceId)?.ownerId, "admin", "the issuer owns the device");
  assert.ok(!load().grants.some(g => g.deviceId === deviceId), "and nobody else gets it, the server Owner included");
  // A code outlives nothing: an Admin who loses the role before it is used pairs nothing.
  const late = await issueCode(base, origin, admin);
  update(d => { delete d.members!.find(m => m.id === "admin")!.role; });
  await assert.rejects(redeem(ws, late.code), { code: 4003 });
  update(d => { d.members!.find(m => m.id === "admin")!.role = "Admin"; });
  offset += 600_001;
});

test("a temporary device is removed when its time ends, and its credential stops working", async () => {
  verify();
  const issued = await issueCode(base, origin, owner, { removeAfter: "7d" });
  assert.equal(issued.removeAfter, "7d");
  // The choice can change while the code waits.
  assert.equal((await call("/api/devices/codes/" + issued.id, "PATCH", { removeAfter: "1h" })).status, 204);
  assert.equal((await call("/api/devices/codes/" + issued.id, "PATCH", { removeAfter: "2h" })).status, 400);
  const before = Date.now();
  const { deviceId, credential, expiresAt } = await redeem(ws, issued.code, { name: "Visitor laptop" });
  assert.ok(expiresAt! >= before + 3_600_000 && expiresAt! <= Date.now() + 3_600_000, "one hour, sent to the computer");
  assert.equal(load().devices.find(d => d.id === deviceId)?.expiresAt, expiresAt);
  assert.ok(journal().includes("Temporary device paired, removed after 1 hour"));
  const host = await connect(deviceId, credential);
  const closed = once(host, "close");
  offset += 3_600_001;
  assert.equal((await closed)[0], 4401, "removed with its credential, so the computer forgets it");
  assert.ok(!load().devices.some(d => d.id === deviceId));
  assert.ok(journal().includes("Temporary device removed when its time ended"));
});

test("changing when a device is removed is for its owner, or the server Owner when it is shared with them, after a recent sign-in, and is journaled", async () => {
  verify();
  const { deviceId } = await pairDevice(base, origin, admin, "Admin temp", "desktop", { removeAfter: "1d" });
  assert.equal((await call(`/api/devices/${deviceId}/expiry`, "PATCH", { removeAfter: "never" }, member)).status, 403, "Users never may");
  verify(Date.now() - 24 * 3600_000);
  assert.equal((await call(`/api/devices/${deviceId}/expiry`, "PATCH", { removeAfter: "never" }, admin)).status, 403);
  assert.ok(load().devices.find(d => d.id === deviceId)?.expiresAt, "still temporary");
  verify();
  assert.equal((await call(`/api/devices/${deviceId}/expiry`, "PATCH", { removeAfter: "forever" }, admin)).status, 400);
  assert.equal((await call(`/api/devices/${deviceId}/expiry`, "PATCH", { removeAfter: "never" }, admin)).status, 204);
  assert.equal(load().devices.find(d => d.id === deviceId)?.expiresAt, undefined);
  assert.ok(journal().includes("Device made permanent"));
  assert.equal((await call(`/api/devices/${deviceId}/expiry`, "PATCH", { removeAfter: "7d" })).status, 403, "not theirs, and not shared with them");
  assert.equal((await call(`/api/devices/${deviceId}/people/owner`, "PUT", { access: "view" }, admin)).status, 204);
  assert.equal((await call(`/api/devices/${deviceId}/expiry`, "PATCH", { removeAfter: "7d" })).status, 204, "the server Owner may, once it is shared with them");
  assert.ok(journal().includes("Device set to be removed after 7 days"));
  // An Admin can't change a device someone else owns.
  const { deviceId: owners } = await pairDevice(base, origin, owner, "Owner's", "desktop");
  assert.equal((await call(`/api/devices/${owners}/expiry`, "PATCH", { removeAfter: "1h" }, admin)).status, 403);
});

test("a computer that asks first starts a stream only when its person allows it", async () => {
  verify();
  const { deviceId, credential } = await pairDevice(base, origin, owner, "Asks first");
  const host = await connect(deviceId, credential, { askFirst: true });
  const open = async () => {
    const viewer = new WebSocket(ws + "/api/stream/" + deviceId, { headers: { origin, cookie: owner } });
    const asked = receive(host);
    await once(viewer, "open");
    const hello = receive(viewer);
    viewer.send(JSON.stringify({ access: "user" }));
    assert.deepEqual(await hello, { pending: "approval", by: "computer" });
    const request = await asked;
    assert.equal(request.op, "consent-request", "nothing starts before the answer");
    assert.deepEqual([request.viewer, request.access], ["Owner", "user"]);
    return { viewer, id: request.id as string };
  };
  // Refused on the computer: the viewer is told, and an administrator can't approve it instead.
  const refused = await open();
  assert.equal((await call(`/api/sessions/${refused.id}/approve`, "POST")).status, 404);
  const closed = once(refused.viewer, "close");
  host.send(JSON.stringify({ op: "consent", id: refused.id, allow: false }));
  assert.equal((await closed)[0], 4003);
  // Allowed without the clipboard: the stream starts, and the clipboard stays off.
  const allowed = await open();
  const start = receive(host);
  const intro = receive(allowed.viewer);
  host.send(JSON.stringify({ op: "consent", id: allowed.id, allow: true, clipboard: false }));
  const started = await start;
  assert.equal(started.op, "start");
  assert.equal(started.id, allowed.id);
  assert.equal(started.permissions.clipboard, false);
  assert.equal((await intro).sessionId, allowed.id);
  // The participants list and the stop arrive before the next request.
  const left = new Promise<void>(resolve => host.on("message", function heard(data) {
    if (JSON.parse(data.toString()).op !== "stop") return;
    host.off("message", heard);
    resolve();
  }));
  allowed.viewer.close();
  await left;
  // Unanswered: refused when the wait ends, and the computer is told to stop asking.
  const unanswered = await open();
  const stop = receive(host);
  const gone = once(unanswered.viewer, "close");
  offset += 2000;
  assert.equal((await gone)[0], 4003);
  assert.deepEqual(await stop, { op: "stop", id: unanswered.id });
  host.terminate();
});

test("a queued unpair requires the old pairing and confirms retries after revocation", async () => {
  verify();
  const { deviceId, credential } = await pairDevice(base, origin, owner, "Offline computer");
  const hash = createHash("sha256").update(credential).digest("base64url");
  const key = createHash("sha256").update("remote host revocation v1\0" + hash).digest();
  const headers = { "x-remote-device": deviceId, authorization: `Bearer ${credential}` };
  const connected = new WebSocket(ws + "/api/host", { headers });
  try {
    assert.equal((await receive(connected)).op, "paired");
    const attempt = async (valid: boolean) => {
      const client = randomBytes(32).toString("base64url");
      const notice = new WebSocket(ws + "/api/host/revoke", { headers: {
        "x-remote-device": deviceId, "x-remote-challenge": client,
      } });
      try {
        const { challenge, proof } = await receive(notice);
        const tag = (label: string) => createHmac("sha256", key)
          .update(`${label}:${deviceId}:${client}:${challenge}`).digest("base64url");
        assert.equal(proof, tag("dashboard"));
        const confirmation = valid ? receive(notice) : once(notice, "close");
        notice.send(JSON.stringify({ proof: valid ? tag("unpair") : proof }));
        if (valid) assert.deepEqual(await confirmation, { confirmation: tag("confirmed") });
        else assert.equal((await confirmation)[0], 1008);
      } finally {
        notice.terminate();
      }
    };

    await attempt(false);
    assert.ok(load().devices.some(device => device.id === deviceId));
    const closed = once(connected, "close", { signal: AbortSignal.timeout(3000) });
    await attempt(true);
    assert.equal((await closed)[0], 4401);
    assert.ok(!load().devices.some(device => device.id === deviceId));
    await attempt(true); // Handles a lost acknowledgement without recreating the device.

    const reconnect = new WebSocket(ws + "/api/host", { headers });
    await new Promise<void>((resolve, reject) => {
      reconnect.once("error", reject);
      reconnect.once("open", () => { reconnect.terminate(); reject(Error("Revoked host was accepted")); });
      reconnect.once("unexpected-response", (_request, response) => {
        response.resume();
        try {
          assert.equal(response.statusCode, 401);
          assert.equal(response.headers["x-remote-credential"], "revoked");
          resolve();
        } catch (error) { reject(error); }
      });
    });
  } finally {
    connected.terminate();
  }
});

test("host and dashboard sync names and icons and reject stale or invalid writes", async () => {
  verify();
  const { deviceId, credential } = await pairDevice(base, origin, owner, "Workshop PC");
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
  try {
    assert.equal((await receive(host)).op, "paired");
    const report = (type: string) => host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [],
      identity: { name: "Local", type, changedAt: Date.now() - 1000, synced: false } }));
    const ack = receive(host);
    report("vm");
    assert.equal((await ack).type, "vm");
    assert.equal(load().devices.find(d => d.id === deviceId)?.name, "Local");
    const push = receive(host);
    const response = await call("/api/devices/" + deviceId, "PATCH", { name: "Office", type: "server" });
    assert.equal(response.status, 204);
    const remote = await push;
    assert.equal(remote.name, "Office");
    assert.equal(remote.type, "server");
    const stale = receive(host);
    report("bad-icon");
    report("phone");
    assert.deepEqual(await stale, remote);
    assert.equal(load().devices.find(d => d.id === deviceId)?.type, "server");
    host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [{ id: 0, name: "One" }] }));
    const viewer = new WebSocket(ws + "/api/stream/" + deviceId, { headers: { origin, cookie: owner } });
    try {
      const start = receive(host);
      await once(viewer, "open");
      const closed = once(viewer, "close", { signal: AbortSignal.timeout(3000) });
      viewer.send(JSON.stringify({ access: "view" }));
      host.send(JSON.stringify({ op: "stream-refused", id: (await start).id }));
      assert.equal((await closed)[1].toString(), "Settings are open on this computer");
    } finally { viewer.terminate(); }
  } finally { host.terminate(); }
});

test("changes are accepted only from the dashboard's own origin, never from another spelling of this computer", async () => {
  verify();
  const send = (from: string) => fetch(base + "/api/devices/codes", {
    method: "POST", headers: { origin: from, cookie: owner, "content-type": "application/json" }, body: "{}",
  });
  const refused = await send(base);
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { error: string }).error, "This request didn't come from Remote.");
  assert.equal((await send("http://127.0.0.1:5173")).status, 403);
  assert.equal((await send("http://evil.example")).status, 403);
  assert.equal((await send(origin)).status, 201, "the configured origin is accepted");
});
