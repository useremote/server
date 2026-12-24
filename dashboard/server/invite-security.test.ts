// Outgoing invitations: who may list, copy and delete them, sealed links and PINs, a PIN limit that holds under parallel
// requests and restarts, invitations that stop working at once, and invitations that go with the Admin who made them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "remote-invite-security-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: file });

// Everything the server prints during these tests, to prove no token or PIN reaches a log.
const printed: string[] = [];
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  const real = console[level].bind(console);
  console[level] = (...args: unknown[]) => { printed.push(args.map(a => a instanceof Error ? `${a.name} ${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a)).join(" ")); real(...args); };
}

const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession, hashToken } = await import("./store.ts");
const { PIN_TRIES } = await import("./invites.ts");
const { inviteKeyFile } = await import("./invite-secrets.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;

update(d => {
  d.owner = { id: "server", userId: "owner-id", name: "Olive Owner", username: "owner" };
  for (const id of ["desk", "den"]) d.devices.push({ id, name: id, type: "laptop", ownerId: "owner-id", settings: {} });
});
const owner = "__Host-remote_session=" + createSession(load().revision);

/** An approved account with a role, on every device, signed in. */
function account(id: string, username: string, role: "Admin" | "User") {
  update(d => {
    (d.members ??= []).push({ id, username, name: username[0]!.toUpperCase() + username.slice(1), createdAt: new Date().toISOString(), ...(role === "Admin" ? { role } : {}) });
    for (const device of d.devices) d.grants.push({ id: id + "-" + device.id, userId: id, deviceId: device.id, access: role === "Admin" ? "full" : "user",
      accepted: true, expiresAt: null, inviteUntil: 0, permissions: { clipboard: role === "Admin", files: role === "Admin", elevated: role === "Admin", terminal: role === "Admin" } });
  });
  return "__Host-remote_session=" + memberSession(id);
}
const adminA = account("admin-a", "alice", "Admin");
const adminB = account("admin-b", "bruno", "Admin");
const user = account("user-c", "casey", "User");

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Every session has just confirmed it's them, with a passkey, unless `stale`. */
function fresh(stale = false) {
  update(d => { for (const s of Object.values(d.sessions)) { s.verifiedAt = stale ? Date.now() - 3600_000 : Date.now(); s.verifiedWith = "passkey"; } });
}
function api(path: string, method = "GET", body?: object, cookie = owner, stale = false) {
  if (method !== "GET") fresh(stale);
  return fetch(base + path, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}
const raw = (path: string, method: string, body: object) =>
  fetch(base + path, { method, headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

type Made = { token: string; pin: string; id: string; url: string };
const secrets: string[] = [];
async function invite(cookie = owner, body: object = {}): Promise<Made> {
  const response = await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["desk"], ...body }, cookie);
  assert.equal(response.status, 201, await response.clone().text());
  const { url, pin } = await response.json() as { url: string; pin: string };
  const token = new URL(url).hash.slice(1);
  const id = load().grants.find(g => g.digest === hashToken(token))!.invite!;
  secrets.push(token, pin);
  return { token, pin, id, url };
}
const list = async (cookie = owner) => {
  const response = await api("/api/invitations", "GET", undefined, cookie);
  return { status: response.status, ids: response.ok ? (await response.json() as { invitations: { id: string }[] }).invitations.map(i => i.id) : [] };
};
const copy = (id: string, what: "link" | "pin", cookie = owner, stale = false) => api(`/api/invitations/${id}/copy`, "POST", { what }, cookie, stale);
const register = (made: Made, username: string, pin = made.pin) =>
  raw("/api/member/register", "POST", { token: made.token, pin, name: "New Person", username, password: "correct horse battery" });
const preview = (made: Made) => raw("/api/invitations/preview", "POST", { token: made.token });
const grantsOf = (made: Made) => load().grants.filter(g => g.invite === made.id);

test("invitations are listed, copied and deleted only by their maker and the Owner", async () => {
  const mine = await invite(adminA, { label: "For Dana" });
  const owners = await invite(owner);
  assert.deepEqual(grantsOf(mine).map(g => g.createdBy), ["admin-a"]);

  // The Owner sees every invitation, an Admin only their own, a User none.
  assert.deepEqual((await list()).ids.sort(), [mine.id, owners.id].sort());
  assert.deepEqual((await list(adminA)).ids, [mine.id]);
  assert.deepEqual((await list(adminB)).ids, []);
  assert.equal((await list(user)).status, 404);
  const row = (await (await api("/api/invitations", "GET", undefined, adminA)).json() as { invitations: Record<string, unknown>[] }).invitations[0]!;
  assert.ok(!("label" in row), "invitations have no label; one sent by an older dashboard is ignored");
  assert.deepEqual(row.createdBy, { id: "admin-a", name: "Alice", you: true });
  assert.equal(row.copyable, true);
  assert.ok(!JSON.stringify(row).includes(mine.token) && !JSON.stringify(row).includes(mine.pin), "the list never carries a secret");

  // Copying needs a recent confirmation, and gives back exactly what was made.
  const stale = await copy(mine.id, "pin", adminA, true);
  assert.equal(stale.status, 403);
  assert.equal((await stale.json() as { reverify?: boolean }).reverify, true);
  assert.deepEqual(await (await copy(mine.id, "pin", adminA)).json(), { pin: mine.pin });
  assert.deepEqual(await (await copy(mine.id, "link", adminA)).json(), { url: mine.url });
  assert.deepEqual(await (await copy(mine.id, "link")).json(), { url: mine.url }, "the Owner copies any invitation");
  // Another Admin and a User can't copy or delete it.
  for (const cookie of [adminB, user]) {
    assert.equal((await copy(mine.id, "pin", cookie)).status, 404);
    assert.equal((await copy(mine.id, "link", cookie)).status, 404);
    assert.equal((await api("/api/invitations/" + mine.id, "DELETE", undefined, cookie)).status, 404);
    assert.equal((await api("/api/invitations/" + grantsOf(mine)[0]!.id, "DELETE", undefined, cookie)).status, 404);
  }
  assert.equal((await copy(owners.id, "pin", adminA)).status, 404, "an Admin can't copy the Owner's invitation");
  assert.equal((await api("/api/invitations/" + owners.id, "DELETE", undefined, adminA)).status, 404);
  assert.equal(grantsOf(mine).length, 1, "still there");

  // Its maker deletes it, by the invitation's id, and the link stops at once.
  assert.equal((await api("/api/invitations/" + mine.id, "DELETE", undefined, adminA)).status, 204);
  assert.equal((await preview(mine)).status, 403);
  assert.equal((await copy(mine.id, "pin", adminA)).status, 404);
  assert.equal((await api("/api/invitations/" + owners.id, "DELETE")).status, 204);
});

test("an invitation offers at most what its maker holds, and loses a device they can no longer share", async () => {
  update(d => { d.grants.find(g => g.id === "admin-a-desk")!.access = "user"; d.grants.find(g => g.id === "admin-a-desk")!.permissions = { files: true };
    d.grants = d.grants.filter(g => g.id !== "admin-a-den"); });
  const make = (body: object) => api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["desk"], ...body }, adminA);
  assert.equal((await make({ deviceIds: ["den"] })).status, 403, "a device they don't manage");
  assert.equal((await make({ permissions: { terminal: true } })).status, 403, "a permission they don't have");
  const mine = await invite(adminA, { permissions: { files: true } });
  const both = await invite(owner, { deviceIds: ["desk", "den"] });
  // Their own access narrows: what the link promised is no longer theirs to give.
  update(d => { d.grants.find(g => g.id === "admin-a-desk")!.permissions = { files: false }; });
  assert.equal(grantsOf(mine).length, 0);
  assert.equal((await preview(mine)).status, 403);
  assert.equal(grantsOf(both).length, 2, "the Owner's link is untouched");
  await api("/api/invitations/" + both.id, "DELETE");
  update(d => {
    const g = d.grants.find(g => g.id === "admin-a-desk")!;
    Object.assign(g, { access: "full", permissions: { clipboard: true, files: true, elevated: true, terminal: true } });
    d.grants.push({ ...structuredClone(g), id: "admin-a-den", deviceId: "den" });
  });
});

test("the link and PIN are sealed at rest under an owner-only key, and the PIN is still checked by its hash", async () => {
  const made = await invite();
  const saved = readFileSync(file, "utf8");
  assert.ok(!saved.includes(made.token) && !saved.includes(made.pin));
  const g = grantsOf(made)[0]!;
  assert.match(g.sealed!, /^v1\./);
  assert.match(g.pin!, /^scrypt\$/);
  assert.ok(existsSync(inviteKeyFile(file)));
  if (process.platform !== "win32") assert.equal(statSync(inviteKeyFile(file)).mode & 0o077, 0);
  // Sealed to this invitation: moved onto another, it doesn't open.
  const other = await invite();
  update(d => { for (const x of d.grants) if (x.invite === other.id) x.sealed = g.sealed; });
  assert.equal((await copy(other.id, "pin")).status, 409);
  // An invitation from before sealing still works, but can't be copied again.
  update(d => { for (const x of d.grants) if (x.invite === made.id) delete x.sealed; });
  const row = (await (await api("/api/invitations")).json() as { invitations: { id: string; copyable: boolean }[] }).invitations.find(i => i.id === made.id)!;
  assert.equal(row.copyable, false);
  assert.equal((await copy(made.id, "link")).status, 409);
  assert.equal((await register(made, "sealedless")).status, 200);
  await api("/api/invitations/" + other.id, "DELETE");
});

test("parallel wrong PINs stop at the limit", async () => {
  const made = await invite();
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => register(made, "racer" + i, "WRONG" + i)));
  const bodies = await Promise.all(answers.map(r => r.json() as Promise<{ error: string; pinTries?: number }>));
  assert.ok(answers.every(r => r.status === 403), answers.map(r => r.status).join());
  const counted = bodies.filter(b => b.pinTries !== undefined).map(b => b.pinTries).sort();
  assert.deepEqual(counted, [1, 2, 3], "exactly three attempts were checked");
  assert.ok(!answers.some(r => r.status === 429));
  assert.equal(grantsOf(made).length, 0, "the invitation is gone");
  assert.equal((await register(made, "racer", made.pin)).status, 403, "even the right PIN can't use it now");
  assert.ok(!load().members?.some(m => m.username.startsWith("racer")));
});

test("the attempt count is on disk before the answer, and survives a restart", async () => {
  const made = await invite();
  for (let i = 1; i < PIN_TRIES; i++) assert.equal((await register(made, "restart", "BAD00" + i)).status, 403);
  // A new process reading the same file, as a restarted dashboard would.
  const store = fileURLToPath(new URL("./store.ts", import.meta.url));
  const read = () => Number(execFileSync(process.execPath, ["--input-type=module", "-e",
    `const { load } = await import(${JSON.stringify("file:///" + store.replace(/\\/g, "/"))}); console.log(load().grants.find(g => g.invite === ${JSON.stringify(made.id)})?.pinTries ?? -1);`],
    { env: { ...process.env, NODE_TEST_CONTEXT: "", REMOTE_AUTH_FILE: file }, encoding: "utf8" }).trim());
  assert.equal(read(), PIN_TRIES - 1);
  // The attempt is written before the PIN is checked: watch the file while the check runs.
  const pending = register(made, "restart", "BAD999");
  let seen = false;
  const done = pending.then(() => true);
  while (!seen && !(await Promise.race([done, new Promise<false>(r => setTimeout(() => r(false), 2))]))) {
    seen = (JSON.parse(readFileSync(file, "utf8")) as { grants: { invite?: string; pinTries?: number }[] }).grants.find(g => g.invite === made.id)?.pinTries === PIN_TRIES;
  }
  assert.ok(seen, "the third attempt was saved while it was being checked");
  assert.equal((await pending).status, 403);
  assert.equal(read(), -1, "revoked on disk");
});

test("a right PIN sent twice at once makes one account and refuses neither", async () => {
  const made = await invite();
  assert.equal((await register(made, "twice", "NOPE01")).status, 403);
  assert.equal((await register(made, "twice", "NOPE02")).status, 403);
  // Two wrong already: the old in-flight count refused the second right PIN with 429.
  const [a, b] = await Promise.all([register(made, "twice"), register(made, "twice")]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal([a, b].filter(r => r.headers.get("set-cookie")).length, 1, "one session");
  assert.equal(load().members!.filter(m => m.username === "twice").length, 1);
  // A different submit with the same link and PIN is refused: the invitation is spent.
  assert.equal((await register(made, "another")).status, 403);
});

test("expired, deleted and redeemed invitations stop working at once", async () => {
  // Expired: gone from the list and the file, and nothing opens it.
  const expired = await invite();
  update(d => { for (const g of d.grants) if (g.invite === expired.id) g.inviteUntil = Date.now() - 1; });
  assert.equal((await preview(expired)).status, 403);
  assert.equal((await register(expired, "late")).status, 403);
  assert.equal((await copy(expired.id, "pin")).status, 404);
  assert.ok(!(await list()).ids.includes(expired.id));
  update(() => {});
  assert.ok(!readFileSync(file, "utf8").includes(expired.id), "dropped from the file at the next write");

  // Deleted.
  const deleted = await invite();
  assert.equal((await api("/api/invitations/" + deleted.id, "DELETE")).status, 204);
  assert.equal((await register(deleted, "deleted")).status, 403);
  assert.equal((await copy(deleted.id, "link")).status, 404);

  // Redeemed: the token and PIN do nothing more, and the sealed copy is gone.
  const used = await invite();
  assert.equal((await register(used, "redeemer")).status, 200);
  assert.ok(load().grants.filter(g => g.userId === load().members!.find(m => m.username === "redeemer")!.id).every(g => !g.sealed && !g.digest && !g.pin));
  assert.equal((await register(used, "redeemer2")).status, 403);
  assert.equal((await copy(used.id, "pin")).status, 404);
  assert.equal((await preview(used)).status, 403);
  const signedIn = "__Host-remote_session=" + memberSession("user-c");
  assert.equal((await api("/api/invitations/accept", "POST", { token: used.token, pin: used.pin }, signedIn)).status, 403);
});

test("an Admin's invitations are revoked when the Admin is deleted, expires or is demoted", async () => {
  const fresh = (id: string, username: string) => ({ cookie: account(id, username, "Admin"), id, username });
  // Deleted.
  const gone = fresh("admin-d", "dora");
  const fromDeleted = await invite(gone.cookie);
  const deleted = await api("/api/users/admin-d", "DELETE", { confirm: "dora" });
  assert.equal(deleted.status, 204, await deleted.clone().text());
  assert.equal((await preview(fromDeleted)).status, 403);
  assert.equal(grantsOf(fromDeleted).length, 0);
  // Expired.
  const ending = fresh("admin-e", "emil");
  const fromExpired = await invite(ending.cookie);
  assert.equal((await preview(fromExpired)).status, 200);
  update(d => { d.members!.find(m => m.id === "admin-e")!.expiresAt = Date.now() - 1; });
  assert.equal((await preview(fromExpired)).status, 403, "at once, before any sweep removes the Admin");
  assert.equal((await register(fromExpired, "fromexpired")).status, 403);
  // Demoted.
  const demoted = fresh("admin-f", "fay");
  const fromDemoted = await invite(demoted.cookie);
  const other = await invite(adminA);
  const change = await api("/api/users/admin-f/permissions", "PUT", { role: "User" });
  assert.equal(change.status, 204, await change.clone().text());
  assert.equal((await preview(fromDemoted)).status, 403);
  assert.equal(grantsOf(fromDemoted).length, 0);
  assert.equal((await preview(other)).status, 200, "other Admins' invitations stay");
  await api("/api/invitations/" + other.id, "DELETE");
});

test("unclaimed invitations without a recorded maker are dropped", async () => {
  const made = await invite();
  update(d => { for (const g of d.grants) if (g.invite === made.id) delete g.createdBy; });
  assert.equal((await preview(made)).status, 403);
  assert.ok(!load().grants.some(g => g.invite === made.id));
});

test("the PIN is checked before a username is", async () => {
  const made = await invite();
  // A taken username with a wrong PIN says only that the PIN is wrong.
  for (const [path, extra] of [["/api/member/register", { password: "correct horse battery" }], ["/api/member/register/options", { kind: "passkey" }]] as const) {
    const probe = await raw(path, "POST", { token: made.token, pin: "ZZZZZZ", name: "Probe", username: "alice", ...extra });
    assert.equal(probe.status, 403);
    assert.match((await probe.json() as { error: string }).error, /PIN/);
  }
  // With the right PIN, a taken username is refused, and costs no attempt.
  const taken = await register(made, "alice");
  assert.equal(taken.status, 409);
  assert.equal(grantsOf(made)[0]!.pinTries, 2);
  await api("/api/invitations/" + made.id, "DELETE");
});

test("update checks are for the Owner and Admins only", async (t) => {
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) =>
    String(input).startsWith("https://api.github.com/") ? Promise.resolve(Response.json([])) : realFetch(input, init));
  assert.equal((await api("/api/update", "GET", undefined, user)).status, 404);
  assert.equal((await api("/api/update/check", "POST", {}, user)).status, 404);
  assert.equal((await api("/api/update/channel", "PUT", { channel: "stable" }, user)).status, 404);
  assert.equal((await api("/api/update", "GET", undefined, adminA)).status, 200);
  assert.equal((await api("/api/update")).status, 200);
  // The handlers check the role themselves too, whatever routes them.
  const { updateRoutes } = await import("./update.ts");
  const token = user.split("=")[1]!;
  for (const key of ["GET /api/update", "POST /api/update/check"]) {
    const req = Object.assign(new (await import("node:stream")).PassThrough(), { headers: { cookie: "__Host-remote_session=" + token }, method: key.split(" ")[0] });
    req.end();
    await assert.rejects(updateRoutes[key]!(req as never, {} as never, {}, new URL(base)), /Not found/);
  }
});

test("no token or PIN reaches a log, History or an error", () => {
  const journal = new DatabaseSync(file + ".activity.sqlite");
  const rows = JSON.stringify(journal.prepare("SELECT * FROM activity").all());
  journal.close();
  assert.ok(rows.includes("Invitation PIN copied") && rows.includes("Invitation link copied"), "copies are recorded");
  const logs = printed.join("\n");
  const pins = secrets.filter(s => /^[0-9A-F]{6}$/.test(s));
  assert.ok(pins.length >= 10);
  for (const secret of secrets) {
    assert.ok(!logs.includes(secret), "not in the server's output");
    assert.ok(!rows.includes(secret), "not in History");
    assert.ok(!readFileSync(file, "utf8").includes(secret), "not in the account file");
  }
});
