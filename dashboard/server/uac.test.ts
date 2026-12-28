// Windows permission prompts across the server: a fake helper speaks the real sealed protocol behind a fake Remote
// Host, which passes its records on. No Windows, no real prompt.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import type { Grant } from "./store.ts";
import { createUacPeer, generateUacKeyPair, type UacChannel } from "./uac-channel.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-uac-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_TEST_HEARTBEAT_MS: "100000" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { enrollmentCode, readCode, UacLink } = await import("./uac.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const cookie = (token: string) => "__Host-remote_session=" + token;
const owner = cookie(createSession(load().revision));
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const verified = (recent: boolean) => update(d => { for (const s of Object.values(d.sessions)) s.verifiedAt = recent ? Date.now() : 1; });
const api = (path: string, method = "GET", body?: object, as = owner) =>
  fetch(base + path, { method, headers: { origin, cookie: as, "content-type": "application/json" }, body: body && JSON.stringify(body) });
const TAG = Buffer.from("remote-uac-relay");
const DESKTOP = "0".repeat(32);
const ID = "a1".repeat(16), SECOND = "b2".repeat(16);

async function until<T>(what: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10)) { const got = await what(); if (got) return got; }
  throw new Error("Nothing came");
}

/** The helper's side of the protocol (link.rs), without a desktop. */
class FakeHelper {
  keys = generateUacKeyPair();
  server?: Buffer;
  channel?: UacChannel;
  got: Buffer[] = [];
  lease = 0;
  /** What each ping said. */
  pings: number[] = [];
  silent = false;
  device: string;
  send: (record: Buffer) => void;
  constructor(device: string, send: (record: Buffer) => void) { this.device = device; this.send = send; }
  now = () => BigInt(Math.floor(performance.now())) + 1_000_000n;
  receive(record: Buffer) {
    if (record.equals(Buffer.from("RUK1"))) return this.send(Buffer.concat([record, this.keys.publicKey]));
    const peer = createUacPeer("helper", Buffer.from(this.device), this.keys.secret, this.server!);
    if (record.subarray(0, 4).toString() === "RUH1") {
      const id = Buffer.alloc(16, performance.now() & 255), time = Buffer.alloc(8);
      time.writeBigUInt64BE(this.now());
      this.channel = peer.context(id, (1n << 64n) - 1n);
      const deadline = this.now() + 5000n;
      return this.send(peer.context(record.subarray(4), deadline).seal(Buffer.concat([Buffer.of(1), id, time]), deadline));
    }
    const body = this.channel!.open(record, this.now());
    if (body[0] !== 2) return void this.got.push(body);
    this.pings.push(this.lease = body[1]!);
    const time = Buffer.alloc(8);
    time.writeBigUInt64BE(this.now());
    if (!this.silent) this.say(Buffer.concat([Buffer.of(3), time]));
  }
  say(body: Buffer) { this.send(this.channel!.seal(body, this.now() + 5000n)); }
  prompt(id: string, kind: 0 | 1, picture = "jpeg", left = 120_000) {
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32BE(left, 1);
    this.say(Buffer.concat([Buffer.of(6), Buffer.from(id, "hex"), head, Buffer.from(picture)]));
  }
  /** An administrator allows the lock screen on this computer, or no longer does. */
  allowLock(on: boolean) { this.result(8, DESKTOP, on ? 0x81 : 0x80); }
  lock(id: string, picture: string) { this.say(Buffer.concat([Buffer.of(9), Buffer.from(id, "hex"), Buffer.from(picture)])); }
  result(op: 7 | 8, id: string, value: number) { this.say(Buffer.concat([Buffer.of(op), Buffer.from(id, "hex"), Buffer.of(value)])); }
  /** What was asked of it since the last look: [op, prompt, rest]. */
  taken() { return this.got.splice(0).map(b => [b[0], b.toString("hex", 1, 17), b.subarray(b[0] === 5 ? 18 : 17).toString(b[0] === 5 ? "utf8" : "hex")]); }
}

function recorder(socket: WebSocket) {
  const json: Record<string, any>[] = [];
  socket.on("message", (data: Buffer, binary: boolean) => { if (!binary) try { json.push(JSON.parse(data.toString())); } catch { /* not ours */ } });
  return { json, take: (match: (m: Record<string, any>) => boolean) => until(() => { const i = json.findIndex(match); return i >= 0 && json.splice(i, 1)[0]; }) };
}

async function pair(name: string) {
  verified(true);
  const { deviceId, credential } = await pairDevice(base, origin, owner, name);
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
  const log = recorder(host);
  const helper = new FakeHelper(deviceId, record => host.send(Buffer.concat([TAG, record])));
  host.on("message", (data: Buffer, binary: boolean) => { if (binary && data.subarray(0, 16).equals(TAG)) helper.receive(data.subarray(16)); });
  await log.take(m => m.op === "paired");
  const health = (extra = {}) => host.send(JSON.stringify({ op: "health", adminInput: true, permissionPrompts: true, enabled: true, uptime: 1, monitors: [], ...extra }));
  return { host, id: deviceId as string, helper, health, ...log };
}

async function enrolled(name: string) {
  const device = await pair(name);
  device.host.send('{"op":"uac-begin"}');
  device.helper.server = Buffer.from((await device.take(m => m.op === "uac-key")).key, "hex");
  device.health();
  device.host.send('{"op":"uac-link","up":true}');
  await until(() => state(device.id).then(s => s === "code"));
  const code = enrollmentCode(device.id, device.helper.server, device.helper.keys.publicKey);
  const done = await api(`/api/devices/${device.id}/permission-prompts`, "POST", { code });
  assert.equal(done.status, 204, await done.text());
  assert.equal((await device.take(m => m.op === "uac-ready")).ready, true);
  device.health();
  await wait(30);
  return device;
}
async function state(id: string, as = owner) {
  const { devices } = await (await api("/api/dashboard", "GET", undefined, as)).json() as { devices: { id: string; permissionPrompts?: string }[] };
  return devices.find(d => d.id === id)?.permissionPrompts;
}

function member(username: string, deviceId: string, access: "full" | "user" | "view") {
  update(d => {
    d.grants = d.grants.filter(g => g.userId !== username || g.deviceId !== deviceId);
    d.grants.push({ id: "g-" + username + deviceId, userId: username, deviceId, access, expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true } as Grant);
    if (!d.members?.some(m => m.username === username)) (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString() });
  });
  return cookie(memberSession(username));
}

async function makeAdmin(username: string) {
  verified(true);
  assert.equal((await api("/api/users/" + username + "/permissions", "PUT", { role: "Admin", grants: [] })).status, 204);
}

async function view(deviceId: string, as: string, access: string) {
  const socket = new WebSocket(`${ws}/api/stream/${deviceId}`, { headers: { origin, cookie: as } });
  const log = recorder(socket);
  await once(socket, "open");
  socket.send(JSON.stringify({ access }));
  const first = await log.take(m => "sessionId" in m);
  return { socket, first, ...log };
}
const notes = async (as: string) => ((await (await api("/api/notifications", "GET", undefined, as)).json()) as { items: any[] }).items.filter(n => n.key?.startsWith("uac:"));
const journal = async () => JSON.stringify(((await (await api("/api/dashboard")).json()) as { events: unknown }).events);

test("the code is the helper's own, however it is typed", () => {
  const vectors = JSON.parse(readFileSync(new URL("../../protocol/uac-channel.json", import.meta.url), "utf8"));
  const code = enrollmentCode(Buffer.from(vectors.device, "hex").toString("ascii"), Buffer.from(vectors.serverPublic, "hex"), Buffer.from(vectors.helperPublic, "hex"));
  assert.equal(code, vectors.code.replaceAll(" ", ""));
  assert.equal(readCode(vectors.code.toLowerCase().replaceAll(" ", "-").replaceAll("1", "l").replaceAll("0", "o")), code);
  assert.equal(readCode(7), "");
});

test("only the device's owner turns it on, with the code from the computer and a fresh confirmation", async () => {
  const device = await pair("Enroll");
  const manager = member("enroll-manager", device.id, "user");
  await makeAdmin("enroll-manager");
  device.health();
  await wait(30);
  assert.equal(await state(device.id), "off");
  const enter = (code: string, as = owner) => api(`/api/devices/${device.id}/permission-prompts`, "POST", { code }, as);
  assert.equal((await enter("000000000000")).status, 409, "nothing waits for a code");
  device.host.send('{"op":"uac-begin"}');
  const server = device.helper.server = Buffer.from((await device.take(m => m.op === "uac-key")).key, "hex");
  device.host.send('{"op":"uac-link","up":true}');
  await until(() => state(device.id).then(s => s === "code"));
  assert.equal(await state(device.id, manager), undefined, "nobody else is told");
  const code = enrollmentCode(device.id, server, device.helper.keys.publicKey);
  verified(true);
  assert.equal((await enter(code, manager)).status, 403);
  verified(false);
  assert.equal(((await (await enter(code)).json()) as { reverify?: boolean }).reverify, true);
  verified(true);
  // A Remote Connect that put its own key in the helper's place shows in the code.
  assert.equal((await enter(enrollmentCode(device.id, server, generateUacKeyPair().publicKey))).status, 400);
  assert.equal(load().devices.find(d => d.id === device.id)!.uac, undefined);
  assert.equal((await enter(code)).status, 204);
  await device.take(m => m.op === "uac-ready" && m.ready);
  assert.equal(await state(device.id), "on");
  const saved = load().devices.find(d => d.id === device.id)!.uac!;
  assert.ok(!(await (await api("/api/dashboard")).text()).includes(saved.secret));
  // Turned off on the computer: the keys go.
  device.health({ permissionPrompts: false });
  await until(() => !load().devices.find(d => d.id === device.id)!.uac);
  await device.take(m => m.op === "uac-ready" && !m.ready);
  device.host.close();
});

test("only the owner answers from a notification, once for everyone", async () => {
  const device = await enrolled("Owner answers");
  const { helper } = device;
  const manager = member("manager", device.id, "user"), control = member("control", device.id, "user");
  await makeAdmin("manager");
  const session = await view(device.id, control, "user");
  helper.prompt(ID, 1, "the picture");
  const [note] = await until(async () => { const all = await notes(owner); return all.length > 0 && all; });
  assert.deepEqual([note.kind, note.state, note.ref, note.deviceId], ["approval", "pending", ID, device.id]);
  assert.ok(!JSON.stringify(note).includes("picture"));
  for (const as of [manager, control]) assert.deepEqual(await notes(as), []);
  assert.deepEqual((await session.take(m => m.uacPrompt)).uacPrompt, { kind: "consent" }, "it waits, and that is all they learn");

  const picture = (as = owner, id = ID) => api(`/api/devices/${device.id}/prompt/${id}`, "GET", undefined, as);
  const shown = await picture();
  assert.deepEqual([shown.status, shown.headers.get("content-type"), shown.headers.get("cache-control"), await shown.text()], [200, "image/jpeg", "no-store", "the picture"]);
  assert.equal((await picture(owner, SECOND)).status, 404);
  const answer = (approve: unknown, as = owner, id = ID) => api(`/api/devices/${device.id}/prompt`, "POST", { id, approve }, as);
  verified(true);
  for (const as of [manager, control, "none=1"]) {
    assert.ok([401, 403].includes((await picture(as)).status));
    assert.ok([401, 403].includes((await answer(true, as)).status));
  }
  verified(false);
  assert.equal((await answer(true)).status, 403, "they have to confirm it is them");
  verified(true);
  assert.equal((await answer("yes")).status, 400);
  assert.deepEqual(helper.taken(), []);

  const first = answer(true);
  await until(() => helper.got.length);
  assert.equal((await answer(false)).status, 409, "one answer counts");
  assert.deepEqual(helper.taken(), [[4, ID, "01"]]);
  helper.result(7, ID, 1);
  assert.equal((await first).status, 204);
  assert.deepEqual((await notes(owner)).map(n => [n.state, n.by]), [["completed", "Owner"]]);
  assert.equal((await session.take(m => "uacPrompt" in m)).uacPrompt, null);
  assert.equal((await answer(true)).status, 409);
  assert.equal((await picture()).status, 404, "the picture went with it");
  for (const text of ["Windows asked for permission", "Approved a Windows permission prompt"]) assert.ok((await journal()).includes(text), text);
  await wait(300);
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()))
    assert.ok(!readFileSync(join(file.parentPath, file.name)).includes("the picture"), file.name);

  // Denied, and one the helper found it couldn't press.
  helper.prompt(SECOND, 1);
  await until(async () => (await notes(owner))[0].ref === SECOND);
  const denied = answer(false, owner, SECOND);
  await until(() => helper.got.length);
  assert.deepEqual(helper.taken(), [[4, SECOND, "00"]]);
  helper.result(8, SECOND, 1);
  assert.equal((await denied).status, 409);
  assert.deepEqual((await until(async () => { const all = await notes(owner); return all[0].kind === "assistance" && all; }))[0].state, "pending");
  assert.equal((await answer(false, owner, SECOND)).status, 409, "only a session can now");
  assert.equal((await picture(owner, SECOND)).status, 404);
  helper.result(7, SECOND, 3);
  await until(async () => (await notes(owner))[0].state === "expired");

  // The helper got no picture of it: nobody approves unseen, but No is always safe.
  const unseen = "c3".repeat(16);
  helper.prompt(unseen, 1, "");
  await until(async () => (await notes(owner))[0].ref === unseen);
  assert.equal((await answer(true, owner, unseen)).status, 409);
  assert.deepEqual(helper.taken(), []);
  const no = answer(false, owner, unseen);
  await until(() => helper.got.length);
  helper.result(7, unseen, 2);
  assert.equal((await no).status, 204);
  session.socket.close();
  device.host.close();
});

test("an Administrative session types into the prompt it sees, and nothing typed is kept", async () => {
  const device = await enrolled("Session");
  const { helper } = device;
  member("session-admin", device.id, "user");
  await makeAdmin("session-admin");
  const admin = member("session-admin", device.id, "full");
  const session = await view(device.id, admin, "full");
  assert.equal(session.first.access, "full");
  await until(() => helper.lease === 1);
  // Elevated windows on the ordinary desktop take the same way. The host gets none of it.
  for (const line of ["move 5 6", "down 65", "up 65"]) session.socket.send(line);
  await until(() => helper.got.length === 3);
  assert.deepEqual(helper.taken().map(t => t.slice(1)), [[DESKTOP, "move 5 6"], [DESKTOP, "down 65"], [DESKTOP, "up 65"]]);
  assert.ok(!device.json.some(m => m.op === "input"));
  // The computer locks with a key down: the release still goes to the helper, and nothing else does.
  device.health({ secureDesktop: "locked" });
  await session.take(m => m.secureDesktop === "locked");
  for (const line of ["down 66", "up 91"]) session.socket.send(line);
  await until(() => helper.got.length);
  assert.deepEqual(helper.taken(), [[5, DESKTOP, "up 91"]]);
  device.health();
  await session.take(m => m.secureDesktop === null);

  helper.prompt(ID, 0, "password prompt");
  const { uacPrompt } = await session.take(m => m.uacPrompt);
  assert.deepEqual([uacPrompt.id, uacPrompt.kind, uacPrompt.version], [ID, "other", 1]);
  assert.equal(await (await api(`/api/devices/${device.id}/prompt/${ID}`, "GET", undefined, admin)).text(), "password prompt");
  assert.equal((await api(`/api/devices/${device.id}/prompt/${ID}`)).status, 404, "the owner has nothing to approve");
  assert.equal((await api(`/api/devices/${device.id}/prompt`, "POST", { id: ID, approve: true })).status, 409);
  helper.taken();
  for (const key of [83, 69, 67]) session.socket.send(`uac ${ID} down ${key}`);
  await until(() => helper.got.length === 3);
  assert.deepEqual(helper.taken(), [83, 69, 67].map(key => [5, ID, `down ${key}`]));
  assert.doesNotMatch(await journal(), /down 83|down 69/);

  // Elevated keys withdrawn from the device: neither the prompt nor its picture is theirs any more.
  verified(true);
  const again = once(session.socket, "close");
  assert.equal((await api("/api/devices/" + device.id + "/policy", "PUT", { privacy: { elevated: false } })).status, 204);
  await again;
  await until(() => helper.lease === 0);
  const plain = await view(device.id, admin, "full");
  assert.deepEqual((await plain.take(m => m.uacPrompt)).uacPrompt, { kind: "other" });
  assert.equal((await api(`/api/devices/${device.id}/prompt/${ID}`, "GET", undefined, admin)).status, 403);
  plain.socket.close();

  // Control may not: its session ends for trying.
  const control = member("session-control", device.id, "user");
  const lower = await view(device.id, control, "full");
  assert.equal(lower.first.access, "user");
  assert.deepEqual((await lower.take(m => m.uacPrompt)).uacPrompt, { kind: "other" });
  assert.equal((await api(`/api/devices/${device.id}/prompt/${ID}`, "GET", undefined, control)).status, 403);
  lower.socket.send("move 1 1");
  assert.equal((await device.take(m => m.op === "input")).line, "move 1 1", "the engine takes ordinary input");
  lower.socket.send(`uac ${ID} down 13`);
  await wait(100);
  assert.deepEqual(helper.taken(), []);
  assert.equal(helper.lease, 0);
  lower.socket.close();
  device.host.close();
});

test("without the helper there are no Administrative sessions, and losing it lowers one", async () => {
  const device = await enrolled("Lost");
  const session = await view(device.id, owner, "full");
  assert.equal(session.first.access, "full");
  device.host.send('{"op":"uac-link","up":false}');
  const [code] = await once(session.socket, "close");
  assert.equal(code, 4005);
  device.health();
  await wait(30);
  const again = await view(device.id, owner, "full");
  assert.equal(again.first.access, "user", "what Remote Connect says about itself isn't enough");
  again.socket.close();
  device.host.close();
});

test("a link that goes quiet starts over, and old records change nothing", async () => {
  let now = 0;
  const events: unknown[] = [], keys = generateUacKeyPair(), device = "0".repeat(32), sent: Buffer[] = [];
  const helper = new FakeHelper(device, record => { sent.push(record); link.receive(record); });
  helper.server = keys.publicKey;
  helper.now = () => BigInt(Math.floor(now)) + 7_000n;
  const link = new UacLink(device, { secret: keys.secret, helper: helper.keys.publicKey }, record => helper.receive(record),
    { lease: () => "session", ready: r => events.push(r), prompt: p => events.push(p.id), closed: (_, why) => events.push(why), lock: () => {} }, () => now);
  link.start();
  assert.ok(link.ready);
  helper.prompt(ID, 1);
  assert.deepEqual(events, [true, ID]);
  link.receive(sent.at(-1)!); // Remote Connect repeats a record: the conversation can't be trusted any more
  assert.deepEqual(events, [true, ID, "lost", false, true]);
  assert.equal(link.answer(ID, true), undefined);
  helper.prompt(SECOND, 1);
  helper.silent = true;
  for (let i = 0; i < 5; i++) { now += 1000; link.tick(); }
  assert.ok(link.ready);
  now += 1000;
  link.tick();
  assert.ok(!link.ready && !link.prompt);
  helper.silent = false;
  for (let i = 0; i < 7; i++) { now += 1000; link.tick(); }
  assert.ok(link.ready);
  // A record held back for longer than it counts.
  const late = helper.channel!.seal(Buffer.concat([Buffer.of(7), Buffer.alloc(17)]), helper.now() + 5000n);
  now += 5001;
  const before = events.length;
  link.receive(late);
  assert.equal(events[before], false);
});

test("the lock screen is for the Administrative session in control, and nothing typed on it is kept", async () => {
  const device = await enrolled("Locked");
  const { helper } = device;
  member("lock-admin", device.id, "user");
  await makeAdmin("lock-admin");
  const admin = member("lock-admin", device.id, "full");
  const locked = () => device.health({ secureDesktop: "locked", lockScreen: true });
  helper.allowLock(true);
  locked();
  await wait(30);
  assert.equal(helper.lease, 0, "nobody is connected, so nothing is asked for");
  helper.lock(ID, "early picture");
  await wait(30);
  assert.deepEqual(helper.taken(), [], "and nothing is taken");

  const session = await view(device.id, admin, "full");
  assert.equal((await device.take(m => m.op === "start")).waitLocked, true);
  assert.equal((await session.take(m => "lockNeeds" in m)).lockNeeds, null);
  await until(() => helper.lease === 3);
  const picture = (as: string, id = ID) => api(`/api/devices/${device.id}/lock-screen/${id}`, "GET", undefined, as);
  assert.equal((await picture(admin)).status, 404);
  helper.lock(ID, "first picture");
  assert.deepEqual((await session.take(m => m.lockScreen)).lockScreen, { id: ID, version: 1 });
  await until(() => helper.got.length);
  assert.deepEqual(helper.taken(), [[10, ID, ""]], "each picture is confirmed");
  helper.lock(ID, "second picture");
  assert.deepEqual((await session.take(m => m.lockScreen)).lockScreen, { id: ID, version: 2 });
  const shown = await picture(admin);
  assert.deepEqual([shown.status, shown.headers.get("content-type"), shown.headers.get("cache-control"), await shown.text()], [200, "image/jpeg", "no-store", "second picture"]);
  assert.equal((await picture(admin, SECOND)).status, 404);
  for (const as of [owner, "none=1"]) assert.ok([401, 403].includes((await picture(as)).status), "not even the owner, outside a session");

  // Someone who watches learns only that it is locked, and can't type.
  const watcher = await view(device.id, owner, "view");
  assert.equal((await watcher.take(m => m.lockNeeds)).lockNeeds, "control");
  watcher.socket.send(`uac ${ID} down 49`);
  await wait(100);
  assert.ok(!watcher.json.some(m => m.lockScreen));
  helper.taken();

  // The PIN goes to the helper alone, bound to this lock. The desktop gets nothing.
  for (const line of [`uac ${ID} down 49`, `uac ${ID} up 49`, "down 50"]) session.socket.send(line);
  await until(() => helper.got.length === 2);
  await wait(50);
  assert.deepEqual(helper.taken(), [[5, ID, "down 49"], [5, ID, "up 49"]]);
  assert.ok(!device.json.some(m => m.op === "input"));

  helper.result(7, ID, 0);
  assert.equal((await session.take(m => "lockScreen" in m)).lockScreen, null);
  assert.equal((await picture(admin)).status, 404, "the picture went with it");
  device.health({ lockScreen: true });
  await session.take(m => m.secureDesktop === null);
  const log = JSON.stringify(JSON.parse(await journal()).filter((a: { deviceId: string }) => a.deviceId === device.id));
  for (const text of ["Opened the lock screen", "The computer was unlocked during a session"]) assert.ok(log.includes(text), text);
  assert.doesNotMatch(log, /down 49|Remote input paused by the lock screen/);
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()))
    assert.ok(!/(first|second|early) picture|down 49/.test(readFileSync(join(file.parentPath, file.name), "utf8")), file.name);

  // Locked again, and the setting is turned off on the computer meanwhile.
  locked();
  helper.lock(SECOND, "third picture");
  await session.take(m => m.lockScreen?.id === SECOND);
  helper.allowLock(false);
  assert.equal((await session.take(m => "lockScreen" in m)).lockScreen, null);
  assert.equal((await session.take(m => m.lockNeeds)).lockNeeds, "setting");
  await until(() => helper.lease === 1);
  assert.equal((await picture(admin, SECOND)).status, 404);
  session.socket.close();
  await until(() => helper.lease === 0);
  device.host.close();
});

test("a locked computer says what is missing to unlock it from here", async () => {
  const device = await enrolled("Missing");
  const { helper } = device;
  const control = member("lock-control", device.id, "user");
  const needs = async (as: string, access: string) => {
    const session = await view(device.id, as, access);
    const { lockNeeds } = await session.take(m => m.lockNeeds);
    session.socket.close();
    await wait(50);
    return lockNeeds;
  };
  device.health({ secureDesktop: "locked" });
  await wait(30);
  assert.equal(await needs(owner, "full"), "update", "a Remote Connect from before this");
  device.health({ secureDesktop: "locked", lockScreen: false });
  await wait(30);
  assert.equal(await needs(owner, "full"), "setting");
  helper.allowLock(true);
  device.health({ secureDesktop: "locked", lockScreen: true });
  await wait(30);
  assert.equal(await needs(control, "user"), "access");
  assert.equal(await needs(owner, "view"), "access");
  assert.equal(helper.lease, 0);
  device.host.send('{"op":"uac-link","up":false}');
  await wait(30);
  assert.equal(await needs(owner, "user"), "helper");
  device.host.close();
});

test("nobody gets a picture that was taken for whoever was in control before", () => {
  const keys = generateUacKeyPair(), device = "0".repeat(32), locks: boolean[] = [];
  let lease: string | undefined = "first";
  // Records of the helper that didn't arrive yet.
  let slow: Buffer[] | undefined;
  const helper: FakeHelper = new FakeHelper(device, record => { if (slow) slow.push(record); else link.receive(record); });
  helper.server = keys.publicKey;
  const link: InstanceType<typeof UacLink> = new UacLink(device, { secret: keys.secret, helper: helper.keys.publicKey },
    record => helper.receive(record), { lease: () => lease, ready: () => {}, prompt: () => {}, closed: () => {}, lock: isNew => locks.push(isNew) });
  const shown = () => link.lock?.picture.toString();
  const arrive = (count: number) => { for (const record of slow!.splice(0, count)) link.receive(record); };
  link.start();
  helper.allowLock(true);
  helper.lock(ID, "first's");
  assert.equal(shown(), "first's");
  helper.taken();
  helper.pings.length = 0;
  // Two more pictures are on their way when somebody else takes control, whose session needs the same things.
  slow = [];
  helper.lock(ID, "first's too");
  lease = "second";
  link.tick();
  assert.deepEqual(helper.pings, [0, 3], "the helper starts over");
  assert.ok(!link.lock && locks.at(-1) === false, "and so does this server, at once");
  helper.lock(SECOND, "second's");
  arrive(1);
  assert.equal(shown(), undefined, "the late one is nobody's");
  arrive(2);
  assert.equal(shown(), undefined);
  assert.deepEqual(helper.taken(), [], "and isn't confirmed");
  arrive(1);
  assert.equal(shown(), "second's");
  assert.deepEqual(helper.taken(), [[10, SECOND, ""]]);
  // The change shows in a picture or an input line before any tick.
  slow = undefined;
  lease = "third";
  helper.lock(SECOND, "second's too");
  assert.equal(shown(), undefined);
  helper.lock(ID, "third's");
  assert.equal(shown(), "third's");
  helper.taken();
  helper.pings.length = 0;
  lease = "fourth";
  link.input("down 49", ID);
  assert.deepEqual(helper.pings, [0, 3]);
  assert.ok(!link.lock);
  assert.deepEqual(helper.taken(), [[5, ID, "down 49"]], "the helper knows which lock it is for");
});

test("changing to less access takes the lock screen and the helper's input away at once", async () => {
  const device = await enrolled("Lowered");
  const { helper } = device;
  device.health({ secureDesktop: "locked", lockScreen: true, liveAccess: true });
  helper.allowLock(true);
  await wait(30);
  const session = await view(device.id, owner, "full");
  await until(() => helper.lease === 3);
  helper.lock(ID, "a picture");
  await session.take(m => m.lockScreen);
  helper.prompt(SECOND, 0);
  assert.equal((await session.take(m => m.uacPrompt)).uacPrompt.id, SECOND);
  session.json.length = 0;
  const change = (level: string) => api(`/api/sessions/${session.first.sessionId}/access`, "POST", { level });
  const lowered = await change("user");
  assert.equal(lowered.status, 204, await lowered.text());
  assert.equal(helper.lease, 0, "not a second later");
  const sent = await until(() => session.json.some(m => m.lockNeeds) && session.json);
  assert.equal(sent.find(m => "access" in m)!.access, "user");
  assert.equal(sent.find(m => "lockScreen" in m)!.lockScreen, null);
  assert.deepEqual(sent.find(m => "uacPrompt" in m)!.uacPrompt, { kind: "other" });
  assert.equal(sent.findLast(m => "lockNeeds" in m)!.lockNeeds, "access");
  helper.taken();
  session.socket.send(`uac ${ID} down 49`);
  await wait(50);
  assert.deepEqual(helper.taken(), []);
  // And back.
  verified(true);
  session.json.length = 0;
  assert.equal((await change("full")).status, 204);
  await until(() => helper.lease === 3);
  assert.equal((await session.take(m => m.uacPrompt?.id)).uacPrompt.id, SECOND);
  assert.equal((await session.take(m => m.lockNeeds === null)).lockNeeds, null);
  session.socket.close();
  device.host.close();
});

test("the lock screen is asked for only once the helper offers it, and an odd message ends the link", () => {
  const keys = generateUacKeyPair(), device = "0".repeat(32), locks: boolean[] = [];
  let lease: string | undefined = "session", readies = 0;
  const make = () => {
    const helper: FakeHelper = new FakeHelper(device, record => link.receive(record));
    helper.server = keys.publicKey;
    const link: InstanceType<typeof UacLink> = new UacLink(device, { secret: keys.secret, helper: helper.keys.publicKey }, record => helper.receive(record),
      { lease: () => lease, ready: () => { readies++; }, prompt: () => {}, closed: () => {}, lock: isNew => locks.push(isNew) });
    link.start();
    return { helper, link };
  };
  const { helper, link } = make();
  /** Read anew each time: the types don't see that the link changes it. */
  const shown = () => link.lock as { id: string; version: number } | undefined;
  assert.equal(helper.lease, 1, "as an older server says it");
  helper.lock(ID, "unasked");
  assert.ok(!link.lock && !locks.length);
  helper.result(8, DESKTOP, 0);
  helper.result(8, ID, 0x81);
  assert.ok(!link.lockAllowed && helper.lease === 1, "a refusal of anything else is no notice");
  helper.allowLock(true);
  assert.equal(helper.lease, 3);
  helper.lock(ID, "asked");
  assert.deepEqual([shown()?.id, shown()?.version, locks.at(-1)], [ID, 1, true]);
  lease = undefined;
  link.tick();
  assert.equal(helper.lease, 0);
  assert.ok(!shown() && locks.at(-1) === false, "it ends with the lease");
  helper.lock(ID, "late");
  assert.equal(shown(), undefined, "nothing new without the lease");
  lease = "session";
  link.tick();
  helper.lock(ID, "again");
  assert.deepEqual([shown()?.id, shown()?.version, locks.at(-1)], [ID, 1, true]);
  link.stop();
  assert.ok(!link.lock && !link.lockAllowed && locks.at(-1) === false);

  const odd = make();
  odd.helper.allowLock(true);
  const before = readies;
  odd.helper.say(Buffer.concat([Buffer.of(11), Buffer.alloc(17)]));
  assert.ok(readies > before && !odd.link.lockAllowed, "it starts over, and has to be told again");
});
