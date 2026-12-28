// Who may do what to a device: every route times every kind of account, that nothing but pairing, sharing and a
// deliberate transfer ever gives an account a device, the move of older files, and streams that end with the access.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import type { AuthData, Grant } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-device-access-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: file, REMOTE_TEST_HEARTBEAT_MS: "100000" });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession, hashToken } = await import("./store.ts");
const { held, manages, mayShare, owns, rank } = await import("./access.ts");
const { expireAccess } = await import("./lifecycle.ts");
const { transferOwnership } = await import("./ownership.ts");
const { prepareAuthFile, AUTH_SCHEMA, migrationNotes } = await import("./data-dir.ts");
const { migrateAccess } = await import("./access-migration.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { revalidate } = await import("./devices.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const ws = base.replace("http:", "ws:");

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const pc = "a".repeat(32), spare = "b".repeat(32);
const credential = "c".repeat(43);
const all = { clipboard: true, files: true, elevated: true, terminal: true };
const grant = (userId: string, deviceId: string, access: Grant["access"], permissions: object = {}): Grant =>
  ({ id: `g-${userId}-${deviceId[0]}`, userId, deviceId, access, permissions, expiresAt: null, inviteUntil: 0, accepted: true });
const person = (id: string, role?: "Admin") => ({ id, username: id, name: id, createdAt: "2026-01-01T00:00:00Z", ...(role ? { role } : {}) });

/** maker owns the PC; former paired the spare and was demoted since. */
const seed = (d: AuthData) => void Object.assign(d, {
  owner: { id: "server-key", userId: "server", name: "Server", username: "server" },
  members: [person("maker", "Admin"), person("helper", "Admin"), person("outsider", "Admin"), person("former"), person("guest"), person("stranger")],
  devices: [{ id: pc, name: "PC", type: "laptop", ownerId: "maker", settings: {}, credentialHash: hashToken(credential) }, { id: spare, name: "Spare", type: "laptop", ownerId: "former", settings: {} }],
  grants: [grant("helper", pc, "full", all), grant("guest", pc, "user", { files: true })],
  devicePolicies: {}, removedDevices: {}, policies: {}, server: {},
});
update(seed);
const cookie = (token: string) => "__Host-remote_session=" + token;
const as: Record<string, string> = { server: cookie(createSession(load().revision, undefined, "", "", Date.now(), "passkey")) };
const signIn = (id: string) => { as[id] = cookie(memberSession(id, undefined, "", "", undefined, "passkey")); };
for (const id of ["maker", "helper", "outsider", "former", "guest", "stranger"]) signIn(id);
const reset = () => update(d => { seed(d); for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });
const api = (path: string, method: string, body: object | undefined, who: string) =>
  fetch(base + path, { method, headers: { origin, cookie: as[who]!, "content-type": "application/json" }, body: body && JSON.stringify(body) });

async function connectHost(health: object = {}) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": pc } });
  await once(host, "message");
  host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [], files: { read: true, write: true, restricted: true }, liveAccess: true, ...health }));
  await new Promise(r => setTimeout(r, 30));
  return host;
}

/** Opens a stream. Resolves with its first message, or undefined when it is refused. */
async function stream(who: string, access = "view") {
  const socket = new WebSocket(ws + "/api/stream/" + pc, { headers: { origin, cookie: as[who]! } });
  const opened = await new Promise<boolean>(resolve => { socket.once("open", () => resolve(true)); socket.once("error", () => resolve(false)); });
  if (!opened) return { socket, first: undefined };
  const first = Promise.race([once(socket, "message").then(([m]) => JSON.parse(String(m))), once(socket, "close").then(() => undefined)]);
  socket.send(JSON.stringify({ access }));
  return { socket, first: await first as Record<string, unknown> | undefined };
}

const ACTORS = ["maker", "helper", "guest", "server", "outsider", "stranger"] as const;
/** Who may, in the order of ACTORS: the device's owner, an Admin with access, a User with access, the server Owner without, an Admin without, a User without. */
const MANAGERS = [true, true, false, false, false, false], REACH = [true, true, true, false, false, false], OWNER = [true, false, false, false, false, false];
const TABLE: [string, string, object | undefined, boolean[]][] = [
  [`/api/devices/${pc}/allowed`, "GET", undefined, REACH],
  [`/api/devices/${pc}/allowed?action=files`, "GET", undefined, REACH],
  [`/api/devices/${pc}/allowed?action=terminal`, "GET", undefined, MANAGERS],
  [`/api/devices/${pc}/files`, "GET", undefined, REACH],
  [`/api/devices/${pc}/files`, "POST", {}, REACH],
  [`/api/devices/${pc}/terminal`, "POST", {}, MANAGERS],
  [`/api/devices/${pc}/power`, "GET", undefined, MANAGERS],
  [`/api/devices/${pc}/power/intents`, "POST", { action: "restart" }, MANAGERS],
  [`/api/devices/${pc}/wake`, "GET", undefined, MANAGERS],
  [`/api/devices/${pc}/wake`, "POST", { confirm: true }, MANAGERS],
  [`/api/devices/${pc}`, "PATCH", { name: "New name" }, MANAGERS],
  [`/api/devices/${pc}/policy`, "PUT", { requireApproval: true }, MANAGERS],
  [`/api/devices/${pc}/people/stranger`, "PUT", { access: "view" }, MANAGERS],
  [`/api/devices/${pc}/people/guest`, "PUT", { access: "view", expiresInMinutes: 5 }, MANAGERS],
  [`/api/devices/${pc}/people/guest`, "DELETE", undefined, [true, true, true, false, false, false]],
  [`/api/devices/${pc}/people/helper`, "DELETE", undefined, MANAGERS],
  [`/api/devices/${pc}/people/helper`, "PUT", { access: "view" }, OWNER],
  [`/api/devices/${pc}/owner`, "POST", { accountId: "outsider", keepAccess: false }, OWNER],
  [`/api/devices/${pc}/expiry`, "PATCH", { removeAfter: "7d" }, OWNER],
  [`/api/devices/${pc}`, "DELETE", undefined, [true, false, false, true, false, false]],
  ["/api/invitations", "POST", { deviceIds: [pc], access: "user", delivery: "copy" }, MANAGERS],
  ["/api/users/guest/permissions", "PUT", { devices: [pc] }, MANAGERS],
];

test("every device route times every kind of account", { timeout: 30000 }, async () => {
  let host = await connectHost();
  for (const [path, method, body, allowed] of TABLE) for (const [i, who] of ACTORS.entries()) {
    reset();
    const response = await api(path, method, body, who);
    const refused = [401, 403, 404].includes(response.status);
    assert.equal(!refused, allowed[i], `${who} ${method} ${path}: ${response.status} ${await response.text()}`);
    if (refused && method !== "GET") {
      const d = load();
      assert.deepEqual(d.devices.map(x => [x.name, x.ownerId, x.expiresAt]), [["PC", "maker", undefined], ["Spare", "former", undefined]], "a refusal changes nothing");
      assert.deepEqual(d.grants.map(g => [g.userId, g.access]), [["helper", "full"], ["guest", "user"]]);
    }
    // The device went, and its computer was cut off: put both back.
    if (!load().devices.some(d => d.id === pc)) { revalidate(); reset(); host = await connectHost(); }
  }
  host.terminate();
});

test("what each account sees of a device it owns, manages, was given, or has nothing to do with", async () => {
  reset();
  const host = await connectHost({ cpu: 12, memory: 34 });
  type Row = { id: string; owns: boolean; manages: boolean; owner?: object; people?: { accountId: string; access: string }[]; health?: { cpu?: number }; ownerId?: string };
  type Board = { devices: Row[]; otherDevices?: object[]; users: { accountId: string; grants?: { deviceId: string }[]; owns?: { id: string }[] }[]; overrides?: object };
  const board = async (who: string) => (await (await api("/api/dashboard", "GET", undefined, who)).json()) as Board;
  for (const who of ["maker", "helper"]) {
    const mine = await board(who);
    assert.equal(mine.devices.length, 1);
    const [row] = mine.devices;
    assert.deepEqual([row!.owns, row!.manages, row!.owner, row!.health?.cpu, row!.ownerId], [who === "maker", true, { id: "maker", name: "maker" }, 12, undefined]);
    assert.deepEqual(row!.people!.map(p => [p.accountId, p.access]), [["guest", "user"], ["helper", "full"]]);
    assert.deepEqual([mine.otherDevices, mine.overrides], [undefined, undefined]);
    assert.deepEqual(mine.users.find(u => u.accountId === "guest")!.grants!.map(g => g.deviceId), [pc]);
  }
  const guest = await board("guest"), seen = guest.devices[0]!;
  assert.deepEqual([seen.owns, seen.manages, seen.owner, seen.people, seen.health?.cpu], [false, false, undefined, undefined, undefined]);
  assert.deepEqual(guest.users.map(u => u.accountId).sort(), ["guest", "server"], "a User sees no other accounts");
  const top = await board("server");
  assert.deepEqual(top.devices, []);
  assert.deepEqual(top.otherDevices, [{ id: pc, name: "PC", type: "laptop", status: "online", owner: { id: "maker", name: "maker" } },
    { id: spare, name: "Spare", type: "laptop", status: "offline", owner: { id: "former", name: "former" } }], "the server Owner sees that they exist, and nothing more");
  assert.deepEqual(top.users.find(u => u.accountId === "maker")!.owns!.map(d => d.id), [pc]);
  assert.deepEqual(top.users.find(u => u.accountId === "guest")!.grants, []);
  const out = await board("outsider");
  assert.deepEqual([out.devices, out.otherDevices], [[], undefined]);
  assert.ok(!JSON.stringify({ ...out, history: [] }).includes(pc), "an Admin without access learns nothing of it");
  // A demoted account keeps the device it owns, manages it, and can share it, but can't pair another.
  const former = await board("former");
  assert.deepEqual(former.devices.map(d => [d.id, d.owns, d.manages]), [[spare, true, true]]);
  assert.equal((await api(`/api/devices/${spare}/people/stranger`, "PUT", { access: "user", permissions: { files: true } }, "former")).status, 204);
  assert.equal((await api(`/api/devices/${spare}/people/helper`, "PUT", { access: "full" }, "former")).status, 204);
  assert.equal((await api("/api/devices/codes", "POST", {}, "former")).status, 404);
  host.terminate();
});

test("nobody gives more than they hold, raises themselves, or touches the owner's access", async () => {
  reset();
  update(d => { Object.assign(d.grants.find(g => g.userId === "helper")!, { access: "user", permissions: { files: true }, expiresAt: Date.now() + 3600_000 }); });
  const put = (who: string, target: string, body: object) => api(`/api/devices/${pc}/people/${target}`, "PUT", body, who);
  assert.equal((await put("helper", "helper", { access: "full" })).status, 403);
  assert.equal((await put("helper", "maker", { access: "view" })).status, 403);
  assert.equal((await put("helper", "stranger", { access: "user", permissions: { terminal: true } })).status, 403);
  assert.equal((await put("helper", "outsider", { access: "full" })).status, 403);
  assert.equal((await put("maker", "stranger", { access: "full" })).status, 400, "Administrative access is for the Owner and Admins");
  assert.equal((await put("helper", "stranger", { access: "user", permissions: { files: true } })).status, 204);
  const given = load().grants.find(g => g.userId === "stranger")!;
  assert.ok(given.expiresAt! <= load().grants.find(g => g.userId === "helper")!.expiresAt!, "access doesn't outlast the access of who gave it");
  // What the owner gave beyond the helper's own stays when the helper changes something else.
  update(d => { d.grants.find(g => g.userId === "guest")!.permissions = { files: true, terminal: true }; });
  assert.equal((await put("helper", "guest", { permissions: { files: false } })).status, 204);
  assert.equal(load().grants.find(g => g.userId === "guest")!.permissions!.terminal, true);
  // The same through the page that edits a person.
  assert.equal((await api("/api/users/guest/permissions", "PUT", { devices: [spare] }, "helper")).status, 403);
  assert.equal((await api("/api/users/stranger/permissions", "PUT", { permissions: { terminal: true } }, "helper")).status, 403);
});

test("access approved or changed by a manager never outlasts or exceeds their own", async () => {
  const soon = Date.now() + 3600_000;
  const helper = { access: "view" as const, permissions: {}, expiresAt: soon };
  // An approved request, with no end and with one after the approver's.
  for (const hours of [undefined, 1, 48]) {
    reset();
    update(d => {
      Object.assign(d.grants.find(g => g.userId === "helper")!, helper);
      d.grants.push({ id: "asked", userId: "stranger", deviceId: pc, access: "view", expiresAt: null, inviteUntil: soon, pendingApproval: true, createdBy: "maker", ...(hours ? { hours } : {}) });
    });
    assert.equal((await api("/api/invitations/asked/approve", "POST", { userId: "stranger" }, "helper")).status, 204);
    const end = load().grants.find(g => g.id === "asked")!.expiresAt;
    assert.ok(end !== null && end <= soon, `${hours} hours: ${end}`);
  }
  // Control and files that someone else gave: a View only Admin may cut them short, not give them more time.
  reset();
  update(d => { Object.assign(d.grants.find(g => g.userId === "helper")!, helper); d.grants.find(g => g.userId === "guest")!.expiresAt = Date.now() + 600_000; });
  const put = (body: object) => api(`/api/devices/${pc}/people/guest`, "PUT", body, "helper");
  const before = load().grants.find(g => g.userId === "guest");
  for (const body of [{ expiresInMinutes: 30 }, { expiresInMinutes: null }, { permissions: { files: false }, expiresInMinutes: 30 }, { access: "user", expiresInMinutes: 30 }]) assert.equal((await put(body)).status, 403, JSON.stringify(body));
  assert.deepEqual(load().grants.find(g => g.userId === "guest"), before);
  assert.equal((await put({ expiresInMinutes: 5 })).status, 204);
  assert.equal((await put({ permissions: { files: false } })).status, 204);
  assert.equal((await put({ access: "view", expiresInMinutes: 30 })).status, 204, "all of what is left is theirs to give");
});

test("a manager's stream on a device that asks for approval ends when they no longer manage it", { timeout: 15000 }, async () => {
  for (const mode of ["view", "user"]) {
    reset();
    update(d => { d.devicePolicies = { [pc]: { requireApproval: true } }; });
    const host = await connectHost();
    const { socket, first } = await stream("helper", mode);
    assert.equal(first?.access, mode);
    const closed = once(socket, "close");
    assert.equal((await api("/api/users/helper/permissions", "PUT", { role: "User" }, "server")).status, 204);
    assert.equal((await closed)[0], 4005);
    const again = await stream("helper", mode);
    assert.deepEqual(again.first, { pending: "approval" }, "and asks like anyone else");
    again.socket.terminate();
    host.terminate();
  }
});

test("who owns what is for the Owner and the device's managers, and people it is shared with see only what they need", async () => {
  reset();
  update(d => { d.members!.find(m => m.id === "former")!.name = "former"; d.devices[0]!.settings = { displayId: 1, video_codec: "hevc", encoder_gpu: "auto" }; });
  const host = await connectHost({ os: "Windows 11", version: "1.2.3" });
  type Row = { accountId: string; owns: { id: string }[]; unpairs?: { id: string }[] };
  const board = async (who: string) => (await (await api("/api/dashboard", "GET", undefined, who)).json()) as { devices: Record<string, unknown>[]; users: Row[] };
  const row = async (who: string, about: string) => { const r = (await board(who)).users.find(u => u.accountId === about)!; return [r.owns.map(d => d.id), r.unpairs?.map(d => d.id)]; };
  assert.deepEqual(await row("server", "former"), [[spare], [spare]]);
  assert.deepEqual(await row("former", "former"), [[spare], [spare]]);
  assert.deepEqual(await row("outsider", "former"), [[], [spare]], "an Admin who may delete the account is told what goes with it");
  assert.deepEqual(await row("helper", "maker"), [[pc], undefined], "a manager of the device");
  assert.deepEqual(await row("outsider", "maker"), [[], undefined]);
  const [mine] = (await board("maker")).devices, [seen] = (await board("guest")).devices;
  assert.deepEqual([mine!.os, mine!.host, (mine!.settings as { encoder_gpu: string }).encoder_gpu], ["Windows 11", "Remote Connect 1.2.3", "auto"]);
  assert.deepEqual([seen!.os, seen!.host, seen!.settings, seen!.policy], ["", "", { displayId: 1, video_codec: "hevc" }, { privacy: { files: true } }]);
  host.terminate();
});

test("a device changes hands only by its owner, to the Owner or an Admin, and the sender keeps what they chose", async () => {
  const give = (who: string, accountId: string, keepAccess: boolean) => api(`/api/devices/${pc}/owner`, "POST", { accountId, keepAccess }, who);
  reset();
  assert.equal((await give("maker", "guest", true)).status, 409, "not to a User");
  assert.equal((await give("maker", "maker", true)).status, 400);
  assert.equal((await give("maker", "nobody", true)).status, 409);
  assert.equal((await give("maker", "helper", true)).status, 204);
  let d = load();
  assert.ok(owns(d, "helper", pc) && !d.grants.some(g => g.userId === "helper"), "the new owner needs no grant");
  assert.deepEqual([held(d, "maker", pc)?.access, owns(d, "maker", pc)], ["full", false]);
  assert.equal(held(d, "guest", pc)?.access, "user", "everyone else keeps what they had");
  assert.equal(held(d, "server", pc), undefined);
  reset();
  assert.equal((await give("maker", "server", false)).status, 204);
  d = load();
  assert.ok(owns(d, "server", pc) && !held(d, "maker", pc));
  assert.equal((await api(`/api/devices/${spare}/owner`, "POST", { accountId: "helper", keepAccess: true }, "former")).status, 204);
  assert.equal(held(load(), "former", spare)?.access, "user", "a User never keeps Administrative access");
});

test("a live stream ends when its grant is revoked, and the device's owner's when they hand it over", { timeout: 15000 }, async () => {
  reset();
  const host = await connectHost();
  const { socket, first } = await stream("guest");
  assert.equal(first?.access, "view");
  const closed = once(socket, "close");
  const before = Date.now();
  assert.equal((await api(`/api/devices/${pc}/people/guest`, "DELETE", undefined, "maker")).status, 204);
  assert.equal((await closed)[0], 4001);
  assert.ok(Date.now() - before < 5000, "without waiting for anything else");
  for (const who of ["guest", "server", "outsider", "stranger"]) assert.equal((await stream(who)).first, undefined, who);

  const mine = await stream("maker");
  assert.equal(mine.first?.access, "view");
  const gone = once(mine.socket, "close");
  assert.equal((await api(`/api/devices/${pc}/owner`, "POST", { accountId: "helper", keepAccess: false }, "maker")).status, 204);
  await gone;
  assert.equal((await stream("maker")).first, undefined);

  // The server Owner ends any session without having access to the device. An Admin without access doesn't.
  const last = await stream("helper");
  const listed = await (await api("/api/dashboard", "GET", undefined, "server")).json() as { sessions: { id: string; canDisconnect: boolean; ip: string }[] };
  assert.deepEqual(listed.sessions.map(s => [s.canDisconnect, s.ip]), [[true, ""]]);
  const ended = once(last.socket, "close");
  assert.equal((await api("/api/sessions/" + listed.sessions[0]!.id, "DELETE", undefined, "outsider")).status, 403);
  assert.equal((await api("/api/sessions/" + listed.sessions[0]!.id, "DELETE", undefined, "server")).status, 204);
  await ended;
  host.terminate();
});

test("a stream waiting for approval is answered by whoever manages the device, and by nobody else", { timeout: 15000 }, async () => {
  reset();
  update(d => { d.devicePolicies = { [pc]: { requireApproval: true } }; });
  const host = await connectHost();
  const { socket, first } = await stream("guest");
  assert.deepEqual(first, { pending: "approval" });
  const board = async (who: string) => (await (await api("/api/dashboard", "GET", undefined, who)).json()) as { sessions: { id: string }[] };
  const { id } = (await board("maker")).sessions[0]!;
  type Notes = { items: { key?: string; state: string }[] };
  const told = async (who: string) => ((await (await api("/api/notifications", "GET", undefined, who)).json()) as Notes).items.some(n => n.key === "approval:" + id);
  assert.deepEqual(await Promise.all(ACTORS.map(told)), MANAGERS);
  for (const who of ["guest", "server", "outsider", "stranger"]) assert.equal((await api(`/api/sessions/${id}/approve`, "POST", {}, who)).status, 403, who);
  const started = once(socket, "message");
  assert.equal((await api(`/api/sessions/${id}/approve`, "POST", {}, "helper")).status, 204);
  assert.equal(JSON.parse(String((await started)[0])).access, "view");
  socket.terminate();
  // A manager is never asked.
  assert.equal((await stream("helper")).first?.access, "view");
  host.terminate();
});

test("deleting or expiring an account unpairs the devices it owns and cuts their computers off", { timeout: 15000 }, async () => {
  for (const how of ["delete", "expire"] as const) {
    reset();
    const host = await connectHost();
    const { socket } = await stream("guest");
    const [streamClosed, hostClosed] = [once(socket, "close"), once(host, "close")];
    if (how === "delete") assert.equal((await api("/api/users/maker", "DELETE", { confirm: "maker" }, "server")).status, 204);
    else update(d => { d.members!.find(m => m.id === "maker")!.expiresAt = Date.now() - 1; });
    await streamClosed;
    assert.equal((await hostClosed)[0], 4401, "the computer is told to forget its credential");
    const d = load();
    assert.ok(!d.devices.some(x => x.id === pc) && !d.grants.some(g => g.deviceId === pc) && !d.members!.some(m => m.id === "maker"));
    assert.equal(d.removedDevices![pc], "maker");
    const again = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": pc } });
    assert.match(String((await once(again, "error"))[0]), /401/);
    assert.ok(d.members!.some(m => m.id === "guest"), "people it was shared with keep their accounts");
  }
  reset();
  signIn("maker");
});

/** What every account has now: access, permissions and until when, by "account device". */
function reach(d: AuthData) {
  const out = new Map<string, NonNullable<ReturnType<typeof held>>>();
  for (const who of [d.owner!.userId ?? d.owner!.id, ...d.members!.map(m => m.id)]) for (const x of d.devices) {
    const h = held(d, who, x.id);
    if (h) out.set(who + " " + x.id, h);
  }
  return out;
}
/** Fails if any account has something it lacked before, but for `except`. */
function neverMore(before: ReturnType<typeof reach>, now: ReturnType<typeof reach>, why: string, except = "") {
  for (const [key, h] of now) {
    if (key === except) continue;
    const had = before.get(key);
    assert.ok(had, `${why}: ${key} gained access`);
    assert.ok(rank(h.access) <= rank(had.access), `${why}: ${key} rose from ${had.access} to ${h.access}`);
    for (const [name, on] of Object.entries(h.permissions)) assert.ok(!on || had.permissions[name as keyof typeof had.permissions], `${why}: ${key} gained ${name}`);
    assert.ok(h.until <= had.until, `${why}: ${key} lasts longer`);
  }
}
/** Small and repeatable: a failure names its seed. */
function random(state: number) {
  const next = () => (state = (state * 48271) % 2147483647) / 2147483647;
  return { next, pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!, chance: (p: number) => next() < p };
}

test("promoting, demoting, handing over the server, pairing, deleting, expiring and policies never give access away", { timeout: 60000 }, async () => {
  const owner = () => load().owner!.userId!;
  const token = (id: string) => cookie(id === owner() ? createSession(load().revision, undefined, "", "", Date.now(), "passkey") : memberSession(id, undefined, "", "", undefined, "passkey"));
  const password = { hash: "x", changedAt: "x" };
  const done = new Map<string, number>();
  for (let run = 1; run <= 6; run++) {
    const r = random(run * 7919);
    reset();
    update(d => { d.password = password; for (const m of d.members!) m.password = password; });
    for (let step = 0; step < 40; step++) {
      // People come and go, so there is always someone to do it to.
      if (load().members!.length < 5) update(x => { x.members!.push({ ...person(`joiner-${run}-${step}`, r.chance(0.5) ? "Admin" : undefined), password }); });
      const d = load(), before = reach(d);
      const who = r.pick(d.members!.map(m => m.id));
      const call = async (path: string, method: string, body: object) => {
        const response = await fetch(base + path, { method, headers: { origin, cookie: token(owner()), "content-type": "application/json" }, body: JSON.stringify(body) });
        assert.equal(response.status, 204, `${method} ${path}: ${await response.text()}`);
      };
      const op = r.pick(["promote", "demote", "transfer", "pair", "delete", "expire", "expire-grant", "policy", "admins-add", "remove"] as const);
      done.set(op, (done.get(op) ?? 0) + 1);
      let except = "";
      if (op === "promote" || op === "demote") await call(`/api/users/${who}/permissions`, "PUT", { role: op === "promote" ? "Admin" : "User" });
      else if (op === "transfer") update(x => { transferOwnership(x, who); });
      else if (op === "pair") {
        const pairer = d.policies?.adminsAddDevices === false ? owner() : r.pick([owner(), ...d.members!.filter(m => m.role === "Admin").map(m => m.id)]);
        const { deviceId } = await pairDevice(base, origin, token(pairer), "Paired " + step);
        except = pairer + " " + deviceId;
        assert.ok(reach(load()).has(except));
      } else if (op === "delete") await call("/api/users/" + who, "DELETE", { confirm: who });
      else if (op === "expire") update(x => { x.members!.find(m => m.id === who)!.expiresAt = Date.now() - 1; expireAccess(x); });
      else if (op === "expire-grant") update(x => { if (x.grants.length) r.pick(x.grants).expiresAt = Date.now() - 1; expireAccess(x); });
      else if (op === "policy") {
        const mine = d.devices.find(x => manages(d, owner(), x.id));
        if (mine) await call(`/api/devices/${mine.id}/policy`, "PUT", { requireApproval: r.chance(0.5) });
      } else if (op === "admins-add") await call("/api/policies", "PUT", { adminsAddDevices: r.chance(0.7) });
      else if (d.devices.length > 1) await call("/api/devices/" + r.pick(d.devices).id, "DELETE", {});
      const now = load();
      neverMore(before, reach(now), `run ${run} step ${step} ${op}`, except);
      // Whoever manages a device can share what they hold and nothing more, and nobody else shares it.
      for (const x of now.devices) for (const m of now.members!) {
        const h = held(now, m.id, x.id);
        if (!manages(now, m.id, x.id)) assert.ok(!mayShare(now, m.id, x.id, "view"));
        else if (h!.access !== "full") assert.ok(!mayShare(now, m.id, x.id, "full"));
      }
    }
  }
  assert.equal(done.size, 10, "every kind of change was tried");
  reset();
  as.server = token("server");
  signIn("maker");
});

type Old = { owner: { userId: string }; members: { id: string; role?: string }[]; devices: { id: string }[];
  grants: { userId: string; deviceId: string; access: Grant["access"]; accepted?: boolean; expiresAt: number | null; permissions: Record<string, boolean> }[] };
/** What an account reached on schema 4: the Owner and Admins everything, others by grant. Temporary permissions are left out: they only added. */
function reachBefore(d: Old, now: number) {
  const out: ReturnType<typeof reach> = new Map();
  for (const x of d.devices) {
    out.set(d.owner.userId + " " + x.id, { access: "full", permissions: { ...all }, until: Infinity });
    for (const m of d.members) {
      const mine = d.grants.filter(g => g.userId === m.id && g.accepted && (g.expiresAt === null || g.expiresAt > now));
      const g = mine.find(g => g.deviceId === x.id);
      if (m.role === "Admin" && mine.length) out.set(m.id + " " + x.id, { access: "full", permissions: { ...all }, until: Math.max(...mine.map(g => g.expiresAt ?? Infinity)) });
      else if (g) out.set(m.id + " " + x.id, { access: g.access === "full" ? "user" : g.access, until: g.expiresAt ?? Infinity,
        permissions: { clipboard: g.permissions.clipboard === true, files: g.access !== "view" && g.permissions.files === true, elevated: false, terminal: g.access !== "view" && g.permissions.terminal === true } });
    }
  }
  return out;
}

test("moving an older file over never adds access, whatever the file says", () => {
  const now = Date.now();
  for (let run = 1; run <= 250; run++) {
    const r = random(run * 104729);
    const members = Array.from({ length: 1 + Math.floor(r.next() * 5) }, (_, i) => person("m" + i, r.chance(0.4) ? "Admin" : undefined));
    const devices = Array.from({ length: 1 + Math.floor(r.next() * 4) }, (_, i) => ({ id: "d" + i, name: "D" + i, type: "laptop", settings: {},
      ...(r.chance(0.8) ? { ownerId: r.pick(["own", "ghost", ...members.map(m => m.id)]) } : {}) }));
    const grants = [...members, person("ghost")].flatMap(m => [...devices.map(d => d.id), "", "gone"].filter(() => r.chance(0.5)).map((deviceId, i) => ({
      id: `${m.id}-${i}`, userId: m.id, deviceId, access: r.pick(["view", "user", "full"] as const), allDevices: r.chance(0.3), inviteUntil: now + 1e6,
      ...(r.chance(0.85) ? { accepted: true } : { pendingApproval: true, hours: 4 }), expiresAt: r.pick([null, null, now + 1e6, now + 2e6, now - 5]),
      permissions: { clipboard: r.chance(0.5), files: r.chance(0.5), elevated: r.chance(0.5), terminal: r.chance(0.5) } })));
    const old = { schema: 4, revision: "r", elevatedOptIn: true, owner: { id: "key", userId: "own", name: "O", username: "o" }, passkeys: [], password: null, totp: null, sessions: {}, server: {}, members, devices, grants,
      policies: { adminsAddDevices: r.chance(0.5), d0: { requireApproval: true } }, overrides: [{ id: "o", grantId: grants[0]?.id, userId: "m0", deviceId: "d0", access: "full", permissions: all, expiresAt: now + 1e6 }] };
    const before = reachBefore(old, now);
    // Whoever paired a device has all of it now, demoted since or not. Only accounts that were let in count.
    const accounts = members.filter(m => grants.some(g => g.userId === m.id && "accepted" in g && (g.expiresAt === null || g.expiresAt > now))).map(m => m.id);
    const paired = (x: object) => "ownerId" in x && accounts.includes(String(x.ownerId)) ? String(x.ownerId) : undefined;
    for (const x of devices) if (paired(x)) before.set(paired(x) + " " + x.id, { access: "full", permissions: { ...all }, until: Infinity });
    const next = structuredClone(old) as unknown as AuthData;
    migrateAccess(next as never, now);
    const why = `seed ${run}`;
    neverMore(before, reach(next), why);
    for (const [i, x] of next.devices.entries()) assert.equal(x.ownerId, paired(devices[i]!) ?? "own", `${why}: ${x.id} keeps an owner who has an account`);
    assert.deepEqual(next.policies, { adminsAddDevices: old.policies.adminsAddDevices }, why);
    // Nobody loses what the model says they keep: a User's grants, and an Admin's access to the Owner's devices.
    for (const m of members) {
      const had = before.get(m.id + " d0"), has = held(next, m.id, "d0");
      if (had && next.devices[0]!.ownerId !== m.id && (!m.role || next.devices.find(x => x.id === "d0")!.ownerId === "own")) assert.deepEqual(has, had, `${why}: ${m.id} keeps d0`);
    }
  }
});

test("a schema 4 file with missing, dangling and demoted owners, waiting people and the server's policy", () => {
  const copy = join(dir, "fixture.json");
  const soon = Date.now() + 3600_000;
  const old = { schema: 4, revision: "r", elevatedOptIn: true, owner: { id: "key", userId: "own", name: "Olive", username: "olive" }, passkeys: [], password: null, totp: null, server: {},
    sessions: { a: { member: "ann", createdAt: 1, expiresAt: soon }, b: { member: "over", createdAt: 1, expiresAt: soon }, c: { createdAt: 1, expiresAt: soon } },
    members: [person("ann", "Admin"), person("ben", "Admin"), person("cat"), person("dan"), person("eve"), person("over"), person("listed")],
    devices: [["mine", "own"], ["old", undefined], ["dangling", "deleted-account"], ["anns", "ann"], ["cats", "cat"]].map(([id, ownerId]) => ({ id, name: id, type: "laptop", settings: {}, ...(ownerId ? { ownerId } : {}) })),
    grants: [
      ...["mine", "old", "dangling", "anns", "cats"].flatMap(x => ["ann", "ben"].map(who => ({ ...grant(who, x, "full", all), id: `${who}-${x}`, allDevices: true }))),
      { ...grant("cat", "cats", "full", { files: true }), id: "cat-cats" }, { ...grant("cat", "anns", "view"), id: "cat-anns" },
      { ...grant("dan", "mine", "user"), id: "dan-mine", accepted: undefined, pendingApproval: true, hours: 5, inviteUntil: soon, createdBy: "ann" },
      { ...grant("eve", "mine", "user"), id: "eve-mine", expiresAt: soon }, { ...grant("eve", "anns", "user"), id: "eve-anns", expiresAt: soon - 1000 },
      { ...grant("over", "mine", "user"), id: "over-mine", expiresAt: 5 }, { ...grant("listed", "", "user"), id: "listed-none" },
      { ...grant("", "mine", "user"), id: "link", accepted: undefined, digest: "x", pinBound: true, inviteUntil: soon, createdBy: "own" },
    ],
    policies: { adminsAddDevices: false, anns: { requireApproval: true }, removed: { requireApproval: true } }, overrides: [] };
  writeFileSync(copy, JSON.stringify(old));
  prepareAuthFile(copy);
  const d = JSON.parse(readFileSync(copy, "utf8")) as AuthData;
  assert.equal(d.schema, AUTH_SCHEMA);
  assert.deepEqual(d.devices.map(x => [x.id, x.ownerId]), [["mine", "own"], ["old", "own"], ["dangling", "own"], ["anns", "ann"], ["cats", "cat"]]);
  const has = (who: string) => d.grants.filter(g => g.userId === who).map(g => [g.deviceId, g.access]).sort();
  assert.deepEqual(has("ann"), [["dangling", "full"], ["mine", "full"], ["old", "full"]], "shown and revocable, on the Owner's devices");
  assert.deepEqual(has("ben"), has("ann"), "and nothing on anyone else's");
  assert.deepEqual(has("cat").map(g => g[0]), ["anns"], "someone demoted keeps the device they paired, which needs no grant");
  assert.deepEqual(has("listed"), [], "someone with no device stays, without a placeholder");
  assert.deepEqual(d.members!.map(m => m.id), ["ann", "ben", "cat", "dan", "eve", "listed"], "an account whose access ended is gone");
  assert.deepEqual(d.members!.find(m => m.id === "dan")!.waiting, { until: soon, hours: 5, createdBy: "ann" });
  assert.equal(d.members!.find(m => m.id === "eve")!.expiresAt, soon, "the account ends when its last access did");
  assert.deepEqual(d.grants.filter(g => g.userId === "eve").map(g => g.expiresAt), [null, soon - 1000]);
  assert.ok(!d.grants.some(g => g.digest || "allDevices" in g) && !("overrides" in d));
  assert.deepEqual(Object.values(d.sessions).map(s => s.member), ["ann", undefined]);
  assert.deepEqual(d.policies, { adminsAddDevices: false });
  assert.deepEqual(Object.keys(d.devicePolicies!), ["anns"]);
  assert.ok(migrationNotes.some(n => /2 device\(s\) paired by someone else/.test(n)) && migrationNotes.some(n => /2 device\(s\) whose owner/.test(n)));
});

test("the server's own policy survives devices being removed", async () => {
  reset();
  assert.equal((await api("/api/policies", "PUT", { adminsAddDevices: false }, "server")).status, 204);
  assert.equal((await api("/api/devices/" + spare, "DELETE", undefined, "server")).status, 204);
  assert.equal(load().policies?.adminsAddDevices, false);
  assert.equal((await api("/api/devices/codes", "POST", {}, "maker")).status, 403);
});
