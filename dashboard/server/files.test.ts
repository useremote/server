// The file manager through a mock host socket and a mock browser. Nothing here touches real folders: the host
// side is a WebSocket this test answers itself.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const dir = mkdtempSync(join(tmpdir(), "remote-files-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_DATA_DIR: dir, REMOTE_TEST_HEARTBEAT_MS: "100000",
  REMOTE_TEST_FILES_ANSWER_MS: "400" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { openFileManagers } = await import("./files.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const owner = "__Host-remote_session=" + createSession(load().revision);

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const XID = "0123456789abcdef";

function api(path: string, method = "GET", body?: object, cookie = owner, from = origin) {
  return fetch(base + path, { method, headers: { origin: from, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

/** The next text message on a socket, parsed, or undefined if none arrives in time. */
async function next(socket: WebSocket, ms = 4000, op?: string): Promise<Record<string, any> | undefined> {
  const signal = AbortSignal.timeout(ms);
  try {
    for (;;) {
      const [payload, binary] = await once(socket, "message", { signal });
      if (binary) continue;
      const m = JSON.parse(payload.toString());
      if (op && m.op !== op) continue;
      return m;
    }
  } catch {
    return undefined;
  }
}

async function nextBinary(socket: WebSocket, ms = 4000): Promise<Buffer | undefined> {
  const signal = AbortSignal.timeout(ms);
  try {
    for (;;) {
      const [payload, binary] = await once(socket, "message", { signal });
      if (binary) return payload as Buffer;
    }
  } catch {
    return undefined;
  }
}

async function pair(name: string) {
  update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  const { deviceId, credential } = await pairDevice(base, origin, owner, name);
  return { id: deviceId, credential };
}

/** A mock host app: it proves its credential, then reports its file switches. */
async function connect(id: string, credential: string, files = { read: true, write: true }) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": id } });
  assert.equal((await next(host))?.op, "paired");
  report(host, files);
  await wait(50);
  return host;
}

function report(host: WebSocket, files: { read: boolean; write: boolean }) {
  // Keys out of order, as the host's JSON library sorts them.
  host.send(JSON.stringify({ enabled: false, files: { ...files, restricted: true }, localAllow: { input: true, elevated: true, displays: true, audio: true }, monitors: [], op: "health", uptime: 1 }));
}

async function ticket(id: string, cookie = owner) {
  const res = await api(`/api/devices/${id}/files`, "POST", {}, cookie);
  return { status: res.status, body: await res.json() as { ticket?: string; error?: string } };
}

type Browser = { socket: WebSocket; closed: Promise<{ code: number; reason: string }> };

async function browser(id: string, ticketId: string | undefined, cookie = owner): Promise<Browser> {
  const socket = new WebSocket(ws + "/api/files/" + id, { headers: { origin, cookie } });
  const closed = new Promise<{ code: number; reason: string }>(resolve => socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  await once(socket, "open");
  socket.send(JSON.stringify({ t: "open", ticket: ticketId }));
  return { socket, closed };
}

/** Opens a file manager the host accepts. Returns the browser and the session id the host saw. */
async function open(id: string, host: WebSocket, cookie = owner) {
  const t = (await ticket(id, cookie)).body.ticket!;
  const asked = next(host, 4000, "files-open");
  const b = await browser(id, t, cookie);
  const ready = next(b.socket);
  const request = (await asked)!;
  assert.equal(request.admin, cookie === owner);
  host.send(JSON.stringify({ id: request.id, op: "files-opened", roots: [{ id: "documents", name: "Documents" }] }));
  assert.deepEqual(await ready, { t: "ready", roots: [{ id: "documents", name: "Documents" }], read: true, write: true });
  return { b, session: request.id as string };
}

async function events() {
  const data = await (await api("/api/dashboard")).json() as { events: { text: string; tag: string; kind: string; user: string }[] };
  return data.events.filter(e => e.tag === "Files");
}

function member(username: string, deviceId: string, access: "view" | "user" | "full", files?: boolean) {
  return "__Host-remote_session=" + memberSession(username, d => {
    (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString() });
    d.grants.push({ id: "g-" + username, userId: username, deviceId, access, accepted: true, inviteUntil: 0, expiresAt: null, ...(files === undefined ? {} : { permissions: { files } }) });
  });
}

test("the owner browses, changes, downloads and uploads through the relay, and each change is recorded", async () => {
  const { id, credential } = await pair("Office");
  const host = await connect(id, credential);
  assert.deepEqual(await (await api(`/api/devices/${id}/files`)).json(), { available: true, read: true, write: true, maxBytes: 256 * 1024 * 1024 });
  const { b, session } = await open(id, host);
  assert.equal(openFileManagers().length, 1);

  // A folder request reaches the host as is, and only its answer comes back.
  b.socket.send(JSON.stringify({ t: "list", rid: "1", root: "documents", path: ["Projects"] }));
  const list = (await next(host, 4000, "files"))!;
  assert.deepEqual(list, { op: "files", id: session, msg: { t: "list", rid: "1", root: "documents", path: ["Projects"] } });
  const entries = [{ name: "a.txt", dir: false, size: 3, modified: 1 }];
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "listing", rid: "1", root: "documents", path: ["Projects"], entries, truncated: false } }));
  assert.deepEqual(await next(b.socket), { t: "listing", rid: "1", root: "documents", path: ["Projects"], entries, truncated: false });
  // An answer nobody asked for goes nowhere.
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "ok", rid: "zz" } }));
  assert.equal(await next(b.socket, 200), undefined);

  b.socket.send(JSON.stringify({ t: "mkdir", rid: "2", root: "documents", path: [], name: "Reports" }));
  assert.equal((await next(host, 4000, "files"))!.msg.t, "mkdir");
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "ok", rid: "2" } }));
  assert.deepEqual(await next(b.socket), { t: "ok", rid: "2" });

  // A download: offered by the host, accepted by the page, chunks arrive without the session id.
  b.socket.send(JSON.stringify({ t: "get", xid: XID, root: "documents", path: [], name: "a.txt" }));
  assert.equal((await next(host, 4000, "files"))!.msg.t, "get");
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "offer", xid: XID, name: "a.txt", size: 3 } }));
  assert.deepEqual(await next(b.socket), { t: "offer", xid: XID, name: "a.txt", size: 3 });
  b.socket.send(JSON.stringify({ t: "accept", xid: XID }));
  assert.equal((await next(host, 4000, "files"))!.msg.t, "accept");
  const chunk = Buffer.concat([Buffer.from(session, "hex"), Buffer.from([0x13]), Buffer.from(XID, "hex"), Buffer.from("abc")]);
  const arrived = nextBinary(b.socket);
  host.send(chunk);
  assert.deepEqual(await arrived, chunk.subarray(16));
  const sha = "a".repeat(64);
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "done", xid: XID, sha256: sha } }));
  assert.deepEqual(await next(b.socket), { t: "done", xid: XID, sha256: sha });
  b.socket.send(JSON.stringify({ t: "complete", xid: XID }));
  assert.equal((await next(host, 4000, "files"))!.msg.t, "complete");

  // An upload: the host accepts, chunks reach it with the session id in front.
  b.socket.send(JSON.stringify({ t: "put", xid: XID, root: "documents", path: ["Reports"], name: "q1.pdf", size: 4, conflict: "fail" }));
  assert.equal((await next(host, 4000, "files"))!.msg.conflict, "fail");
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "accept", xid: XID } }));
  assert.deepEqual(await next(b.socket), { t: "accept", xid: XID });
  const piece = Buffer.concat([Buffer.from([0x12]), Buffer.from(XID, "hex"), Buffer.from("data")]);
  const forwarded = nextBinary(host);
  b.socket.send(piece);
  assert.deepEqual(await forwarded, Buffer.concat([Buffer.from(session, "hex"), piece]));
  // More bytes than announced cancel it on both sides.
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "ack", xid: XID, bytes: 4 } }));
  assert.equal((await next(b.socket))!.t, "ack");
  b.socket.send(JSON.stringify({ t: "done", xid: XID, sha256: sha }));
  assert.equal((await next(host, 4000, "files"))!.msg.sha256, sha);
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "complete", xid: XID, name: "q1 (1).pdf" } }));
  assert.deepEqual(await next(b.socket), { t: "complete", xid: XID, name: "q1 (1).pdf" });

  b.socket.send(JSON.stringify({ t: "end" }));
  assert.equal((await next(host, 4000, "files-close"))!.id, session);
  assert.equal((await b.closed).code, 4001);
  const log = (await events()).map(e => e.text);
  for (const text of ["File manager opened", "New folder Documents\\Reports", "Downloaded Documents\\a.txt, 1 KB",
    "Uploaded Documents\\Reports\\q1.pdf (saved as q1 (1).pdf), 1 KB", "File manager closed: closed from the dashboard"]) {
    assert.ok(log.includes(text), `recorded: ${text} in ${JSON.stringify(log)}`);
  }
  assert.ok((await events()).every(e => e.kind === "security"));
  host.close();
});

test("paths that leave a folder, and messages out of turn, end the file manager before the host sees them", async () => {
  const { id, credential } = await pair("Strict");
  const host = await connect(id, credential);
  for (const bad of [
    { t: "list", rid: "1", root: "documents", path: [".."] },
    { t: "list", rid: "1", root: "documents", path: ["C:"] },
    { t: "get", xid: XID, root: "documents", path: [], name: "notes.txt:secret" },
    { t: "list", rid: "1", root: "C:\\Windows", path: [] },
    { t: "put", xid: XID, root: "documents", path: [], name: "a", size: 1, conflict: "overwrite" },
  ]) {
    const { b } = await open(id, host);
    b.socket.send(JSON.stringify(bad));
    assert.equal((await b.closed).code, 4001, JSON.stringify(bad));
    assert.equal(await next(host, 100, "files"), undefined, "nothing reached the host");
  }
  host.close();
});

test("the computer's switches decide: changes need write, everything closes when both are off", async () => {
  const { id, credential } = await pair("Switches");
  const host = await connect(id, credential, { read: true, write: false });
  const t = (await ticket(id)).body.ticket!;
  const asked = next(host, 4000, "files-open");
  const b = await browser(id, t);
  const ready = next(b.socket);
  host.send(JSON.stringify({ op: "files-opened", id: (await asked)!.id, roots: [] }));
  assert.deepEqual(await ready, { t: "ready", roots: [], read: true, write: false });
  b.socket.send(JSON.stringify({ t: "rename", rid: "1", root: "documents", path: [], name: "x", to: "y" }));
  assert.deepEqual(await next(b.socket), { t: "error", rid: "1", reason: "disabled" });
  assert.equal(await next(host, 100, "files"), undefined);
  report(host, { read: false, write: false });
  const closed = await b.closed;
  assert.equal(closed.code, 4003);
  assert.match(closed.reason, /turned off on the computer/);
  const state = await (await api(`/api/devices/${id}/files`)).json() as { available: boolean; reason: string };
  assert.equal(state.available, false);
  assert.match(state.reason, /Turn on Send and receive files/);
  assert.equal((await ticket(id)).status, 409);
  host.close();
});

test("tickets are single use, bound to the session, and the socket checks the origin", async () => {
  const { id, credential } = await pair("Tickets");
  const host = await connect(id, credential);
  const t = (await ticket(id)).body.ticket!;
  const other = "__Host-remote_session=" + createSession(load().revision);
  const stolen = await browser(id, t, other);
  assert.equal((await stolen.closed).code, 4003, "another session can't use it");
  const replay = await browser(id, t);
  assert.equal((await replay.closed).code, 4003, "used up");
  const foreign = new WebSocket(ws + "/api/files/" + id, { headers: { origin: "https://evil.example", cookie: owner } });
  assert.equal((await once(foreign, "unexpected-response"))[1].statusCode, 403);
  const anonymous = new WebSocket(ws + "/api/files/" + id, { headers: { origin } });
  assert.equal((await once(anonymous, "unexpected-response"))[1].statusCode, 403);
  assert.equal((await api(`/api/devices/${id}/files`, "POST", {}, owner, "https://evil.example")).status, 403);
  assert.equal(await next(host, 100, "files-open"), undefined, "nothing reached the host");
  host.close();
});

test("members need a grant with files in a mode with control, and no approval rule; changes end an open file manager", async () => {
  const { id, credential } = await pair("Shared");
  const host = await connect(id, credential);
  const noFiles = member("nofiles", id, "full");
  const asked = await ticket(id, noFiles);
  assert.equal(asked.status, 403);
  assert.match(asked.body.error ?? "", /doesn't include sending and receiving files/);
  const viewer = member("viewer", id, "view", true);
  const viewing = await ticket(id, viewer);
  assert.equal(viewing.status, 403, "file transfer needs Control: a stored permission on a View Only grant is ignored");
  assert.match(viewing.body.error ?? "", /Control/);
  assert.equal(viewing.body.ticket, undefined);
  assert.equal(((await (await api(`/api/devices/${id}/files`, "GET", undefined, viewer)).json()) as { available: boolean }).available, false);
  const stranger = member("stranger", "f".repeat(32), "full");
  assert.equal((await ticket(id, stranger)).status, 404, "no grant for this device");

  // An account whose access ends is no different: it has files when the permission is on, and not otherwise.
  const timed = member("timed-files", id, "user", true);
  update(d => { d.grants.find(g => g.userId === "timed-files")!.expiresAt = Date.now() + 60_000; });
  const timedState = await api(`/api/devices/${id}/files`, "GET", undefined, timed);
  assert.equal((await timedState.json() as { available: boolean }).available, true);
  const without = member("without-files", id, "user", false);
  const withoutState = await api(`/api/devices/${id}/files`, "GET", undefined, without);
  assert.equal((await withoutState.json() as { available: boolean }).available, false);
  assert.equal((await api(`/api/devices/${id}/files`, "POST", {}, without)).status, 403);

  const allowed = member("files", id, "user", true);
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, files: { read: true, write: true }, monitors: [], uptime: 1 }));
  await wait(50);
  assert.equal((await api("/api/devices/" + id + "/files", "POST", { admin: true, role: "Owner" }, allowed)).status, 403);
  report(host, { read: true, write: true });
  await wait(50);
  const { b, session } = await open(id, host, allowed);
  b.socket.send(JSON.stringify({ t: "list", rid: "acl", root: "documents", path: ["Private"], admin: true }));
  const forwarded = (await next(host, 4000, "files"))!;
  assert.equal(forwarded.msg.admin, undefined);
  const denied = next(b.socket);
  host.send(JSON.stringify({ op: "files", id: session, msg: { t: "error", rid: "acl", reason: "admin-required" } }));
  assert.equal((await denied)?.reason, "admin-required");
  // The owner asks for approval per connection: members can't open files without a stream.
  update(d => { (d as unknown as { devicePolicies: Record<string, unknown> }).devicePolicies = { [id]: { requireApproval: true } }; });
  await api("/api/dashboard");
  const ended = await b.closed;
  assert.equal(ended.code, 4003);
  assert.match(ended.reason, /approve/);
  assert.match((await ticket(id, allowed)).body.error ?? "", /approve/);
  update(d => { (d as unknown as { devicePolicies: Record<string, unknown> }).devicePolicies = {}; });

  // Device privacy turned off ends it for the owner too.
  const { b: mine } = await open(id, host);
  update(d => { (d as unknown as { devicePolicies: Record<string, unknown> }).devicePolicies = { [id]: { privacy: { files: false } } }; });
  await api("/api/dashboard");
  assert.match((await mine.closed).reason, /off in this device's settings/);
  update(d => { (d as unknown as { devicePolicies: Record<string, unknown> }).devicePolicies = {}; });

  const refusals = (await events()).filter(e => e.text.startsWith("File manager refused"));
  assert.ok(refusals.some(e => e.user === "nofiles"), "a member's refused attempt is recorded");
  host.close();
});

test("the computer going away ends the file manager, and a computer that never answers is given up on", async () => {
  const { id, credential } = await pair("Leaving");
  let host = await connect(id, credential);
  const { b } = await open(id, host);
  host.close();
  assert.equal((await b.closed).code, 4012);
  host = await connect(id, credential);
  const silent = await browser(id, (await ticket(id)).body.ticket!);
  assert.match((await silent.closed).reason, /didn't answer/);
  host.close();
  await wait(50);
  const state = await (await api(`/api/devices/${id}/files`)).json() as { available: boolean; reason: string };
  assert.match(state.reason, /Turn this device on/);
  assert.equal(openFileManagers().length, 0);
});

test("an open file manager ends when the account loses Control, the permission, its access date or itself", async () => {
  const { id, credential } = await pair("Revoked files");
  const host = await connect(id, credential);
  const cases: [string, (d: ReturnType<typeof load>, u: string) => void][] = [
    ["control", (d, u) => { d.grants.find(g => g.userId === u)!.access = "view"; }],
    ["permission", (d, u) => { d.grants.find(g => g.userId === u)!.permissions = { files: false }; }],
    ["date", (d, u) => { d.grants.find(g => g.userId === u)!.expiresAt = Date.now() - 1; }],
    ["account", (d, u) => { d.grants = d.grants.filter(g => g.userId !== u); d.members = d.members!.filter(m => m.id !== u); for (const [k, s] of Object.entries(d.sessions)) if (s.member === u) delete d.sessions[k]; }],
  ];
  for (const [why, change] of cases) {
    const username = "files-" + why;
    const cookie = member(username, id, "user", true);
    const { b } = await open(id, host, cookie);
    update(d => change(d, username));
    const ended = await Promise.race([b.closed, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2000))]);
    assert.ok(ended, why + ": the file manager closed");
    assert.notEqual((await ticket(id, cookie)).status, 201, why + ": no new one");
  }
  host.close();
});
