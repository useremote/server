// Accounts: the one-time move from email to username, who may disconnect whom, handing over ownership, a second step
// after a passkey or security key, and access that ends. Servers here run on temporary folders; nothing real is read.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const dir = mkdtempSync(join(tmpdir(), "remote-accounts-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: file, REMOTE_TEST_HEARTBEAT_MS: "100000" });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession, hashToken, roleOf } = await import("./store.ts");
const { mayEnd } = await import("./access.ts");
const { hashPassword } = await import("./password.ts");
const { codeAt, newSecret } = await import("./totp.ts");
const { migrateAccounts, isUsername } = await import("./usernames.ts");
const { prepareAuthFile, AUTH_SCHEMA } = await import("./data-dir.ts");
const { INVITE_MS } = await import("./invites.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const PASSWORD = "correct horse battery staple";
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const hash = await hashPassword(PASSWORD);

update(d => {
  d.owner = { id: "owner-id", userId: "owner", name: "Owner", username: "owner" };
  d.password = { hash, changedAt: new Date().toISOString() };
  d.devices.push({ id: "desk", name: "Desk", type: "laptop", ownerId: "owner", settings: {} }, { id: "den", name: "Den", type: "laptop", ownerId: "owner", settings: {} });
});
const cookie = (token: string) => "__Host-remote_session=" + token;
let owner = cookie(createSession(load().revision));

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The dashboard's "Confirm it's you", done for the Owner's sessions. */
const fresh = () => update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
function api(path: string, method = "GET", body?: object, as = owner) {
  if (method !== "GET") fresh();
  return fetch(base + path, { method, headers: { origin, cookie: as, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

type Seed = { role?: "Admin"; password?: boolean; devices?: string[]; access?: "view" | "user" | "full"; pending?: boolean; expiresAt?: number | null;
  permissions?: Record<string, boolean>; passkeys?: object[]; totp?: { secret: string; enabledAt: string; lastStep: number } };
/** An account with grants, as if it had been invited and approved. */
function seed(username: string, o: Seed = {}) {
  update(d => {
    (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString(), ...(o.role ? { role: o.role } : {}),
      ...(o.password === false ? {} : { password: { hash, changedAt: new Date().toISOString() } }),
      ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}), ...(o.pending ? { waiting: { until: Date.now() + 86400_000 } } : {}),
      ...(o.passkeys ? { passkeys: o.passkeys as never } : {}), ...(o.totp ? { totp: o.totp } : {}) });
    for (const deviceId of o.devices ?? ["desk"]) {
      d.grants.push({ id: "g-" + username + "-" + deviceId, userId: username, deviceId, access: o.role === "Admin" ? "full" : o.access ?? "user",
        expiresAt: null, inviteUntil: Date.now() + 86400_000, ...(o.pending ? { pendingApproval: true } : { accepted: true }),
        ...(o.role === "Admin" ? { permissions: { clipboard: true, files: true, elevated: true, terminal: true } } : o.permissions ? { permissions: o.permissions } : {}) } as never);
    }
  });
  return cookie(memberSession(username));
}

test("who may end whose session on a device", () => {
  const person = (id: string, role?: "Admin") => ({ id, username: id, name: id, createdAt: "x", ...(role ? { role } : {}) });
  const grant = (userId: string, access: "user" | "full") => ({ id: "g-" + userId, userId, deviceId: "pc", access, expiresAt: null, inviteUntil: 0, accepted: true });
  const d = { ...load(), owner: { id: "s", userId: "server", name: "S", username: "server" },
    members: [person("maker", "Admin"), person("helper", "Admin"), person("peer", "Admin"), person("guest"), person("guest2"), person("outsider", "Admin")],
    devices: [{ id: "pc", name: "PC", type: "laptop", ownerId: "maker", settings: {} }],
    grants: [grant("helper", "full"), grant("peer", "full"), grant("guest", "user"), grant("guest2", "user")] } as ReturnType<typeof load>;
  // [actor, target] -> allowed
  const table: [string, string, boolean][] = [
    ["guest", "guest", true], ["guest", "guest2", false], ["guest", "helper", false], ["guest", "maker", false], ["guest", "server", false],
    ["helper", "helper", true], ["helper", "guest", true], ["helper", "peer", false], ["helper", "maker", false],
    ["maker", "maker", true], ["maker", "helper", true], ["maker", "guest", true], ["maker", "server", true],
    ["server", "maker", true], ["server", "helper", true], ["server", "guest", true],
    ["outsider", "guest", false], ["outsider", "maker", false],
  ];
  for (const [actor, target, allowed] of table) assert.equal(mayEnd(d, actor, target, "pc"), allowed, `${actor} ending ${target}`);
});

test("existing accounts keep working after the move from email to username, on a copy and with a backup", () => {
  const copy = join(dir, "legacy", "auth.json");
  const future = Date.now() + 3600_000;
  const legacy = {
    schema: 2, revision: "r", passkeys: [], password: null, totp: null, elevatedOptIn: true,
    owner: { id: "o1", name: "Mina Park", email: "mina.park@example.test" },
    devices: [{ id: "d1", name: "Desk", type: "laptop", settings: {} }],
    members: [
      { email: "sam@example.test", name: "Sam", emailVerified: true, password: { hash: "h", changedAt: "x" }, createdAt: "x", role: "Temporary User" },
      { email: "sam@another.test", name: "Sam Two", emailVerified: true, createdAt: "x", role: "Admin" },
      { email: "Kim.Lee@Example.test", name: "Kim", emailVerified: false, password: { hash: "h", changedAt: "x" }, createdAt: "x" },
      { email: "x@example.test", name: "", emailVerified: true, createdAt: "x" },
    ],
    grants: [
      { id: "g1", email: "sam@example.test", deviceId: "d1", access: "user", accepted: true, expiresAt: future, inviteUntil: 0 },
      { id: "g2", email: "sam@another.test", deviceId: "d1", access: "user", accepted: true, expiresAt: null, inviteUntil: 0 },
      { id: "g3", email: "kim.lee@example.test", deviceId: "d1", access: "full", accepted: true, expiresAt: null, inviteUntil: 0, permissions: { elevated: true, files: true } },
      { id: "g4", email: "x@example.test", deviceId: "d1", access: "full", accepted: true, expiresAt: null, inviteUntil: 0 },
      { id: "g5", email: "later@example.test", deviceId: "d1", access: "view", digest: "unclaimed", inviteUntil: future, expiresAt: null },
    ],
    sessions: {
      a: { member: "kim.lee@example.test", createdAt: 1, expiresAt: future },
      b: { createdAt: 1, expiresAt: future },
      c: { member: "unknown@example.test", createdAt: 1, expiresAt: future },
    },
  };
  mkdirSync(join(dir, "legacy"), { recursive: true });
  const before = JSON.stringify(legacy);
  writeFileSync(copy, before);
  const backup = prepareAuthFile(copy);
  assert.equal(readFileSync(backup, "utf8"), before, "the file as it was is kept");
  const raw = readFileSync(copy, "utf8");
  const data = JSON.parse(raw);
  assert.equal(data.schema, AUTH_SCHEMA);
  assert.ok(!/@example\.test|@another\.test|"email"|emailVerified/.test(raw), "no address is left in the file");
  assert.equal(data.owner.username, "mina.park");
  const usernames = data.members.map((m: { username: string }) => m.username);
  assert.equal(new Set(usernames).size, usernames.length, "every account has its own username");
  for (const u of [data.owner.username, ...usernames]) assert.ok(isUsername(u), u + " is a valid username");
  const sam = data.members[0], samTwo = data.members[1], kim = data.members[2];
  const idsOf = [data.owner.userId, ...data.members.map((m: { id: string }) => m.id)];
  assert.ok(idsOf.every((i: unknown) => typeof i === "string" && (i as string).length >= 16), "every account has a permanent id");
  assert.equal(new Set(idsOf).size, idsOf.length, "and no two share one");
  assert.equal(sam.username, "sam");
  assert.notEqual(samTwo.username, "sam", "two people with the same local part get different usernames");
  assert.equal(kim.username, "kim.lee");
  assert.equal(sam.role, undefined, "Temporary User is gone: they are Users");
  assert.equal(samTwo.role, "Admin");
  const grant = (id: string) => data.grants.find((g: { id: string }) => g.id === id);
  assert.equal(grant("g1").userId, sam.id, "grants name the account's id");
  assert.equal(grant("g1").username, undefined, "not the username");
  assert.equal(sam.expiresAt, future, "their end date stays, now on the account");
  assert.equal(grant("g1").expiresAt, null);
  assert.equal(grant("g1").permissions.files, false, "a former temporary user still has no file transfers");
  assert.deepEqual(grant("g2").permissions, { clipboard: true, files: true, elevated: true, terminal: true }, "an Admin has everything");
  assert.equal(data.devices[0].ownerId, data.owner.userId, "a device nobody is recorded for is the Owner's");
  assert.deepEqual(grant("g3").permissions, { clipboard: true, files: true, elevated: true }, "what a User had is explicit");
  assert.equal(grant("g3").access, "full");
  assert.equal(grant("g4").access, "user", "Full without elevated keys was Control");
  assert.equal(grant("g5"), undefined, "an unclaimed invitation is gone");
  assert.deepEqual(Object.values(data.sessions).map(s => (s as { member?: string }).member), [kim.id, undefined], "sessions follow, and an unknown person's goes");
  // Running it again changes nothing.
  const settled = readFileSync(copy, "utf8");
  prepareAuthFile(copy);
  assert.equal(readFileSync(copy, "utf8"), settled);
  // The in-memory step is the same one.
  const direct = migrateAccounts(JSON.parse(before));
  assert.equal(direct.invitations, 1);
  assert.equal(direct.usernames["sam@example.test"], "sam");
});

test("an invitation lasts ten minutes", () => {
  assert.equal(INVITE_MS, 10 * 60_000);
});

test("ownership moves to an approved account after confirming it, and the old Owner becomes an Admin", async () => {
  const heir = seed("heir");
  seed("waiting", { pending: true });
  seed("timed", { expiresAt: Date.now() + 86400_000 });
  seed("bare", { password: false });
  const deputy = seed("deputy", { role: "Admin" });
  const post = (body: object, as = owner) => api("/api/owner/transfer", "POST", body, as);
  // Handing over the server needs a passkey or an authenticator code, never a password alone.
  const strongly = (how: "passkey" | "password" = "passkey") => update(d => { for (const s of Object.values(d.sessions)) s.verifiedWith = how; });
  strongly();

  assert.equal((await post({ userId: "heir", confirm: "heir" }, deputy)).status, 403, "an Admin can't");
  assert.equal((await post({ userId: "heir", confirm: "heir" }, heir)).status, 404, "a User has no such route");
  assert.equal((await post({ userId: "heir", confirm: "someone else" })).status, 400, "the new Owner's username is typed to confirm");
  assert.equal((await post({ userId: "nobody", confirm: "nobody" })).status, 404);
  assert.equal((await post({ userId: "owner", confirm: "owner" })).status, 404, "not to yourself");
  assert.equal((await post({ userId: "waiting", confirm: "waiting" })).status, 409, "not approved yet");
  assert.equal((await post({ userId: "timed", confirm: "timed" })).status, 409, "the Owner can't have temporary access");
  assert.equal((await post({ userId: "bare", confirm: "bare" })).status, 409, "no way to sign in");
  update(d => { d.sessions[hashToken(owner.split("=")[1]!)]!.verifiedAt = Date.now() - 3600_000; });
  const unconfirmed = await fetch(base + "/api/owner/transfer", { method: "POST", headers: { origin, cookie: owner, "content-type": "application/json" },
    body: JSON.stringify({ userId: "heir", confirm: "heir" }) });
  assert.equal(unconfirmed.status, 403);
  assert.equal(((await unconfirmed.json()) as { reverify: boolean }).reverify, true, "a passkey or authenticator confirmation is asked for first");
  strongly("password");
  const weak = await post({ userId: "heir", confirm: "heir" });
  assert.equal(weak.status, 403, "a recent password alone isn't enough");
  assert.equal(((await weak.json()) as { strong: boolean }).strong, true);
  assert.equal(load().owner!.username, "owner");
  strongly();

  const moved = await post({ userId: "heir", confirm: "Heir" });
  assert.equal(moved.status, 200);
  const d = load();
  assert.equal(d.owner!.username, "heir");
  assert.equal(d.owner!.id, "owner-id", "the activity journal keeps its key");
  assert.equal(roleOf(d, "heir"), "Owner");
  assert.equal(roleOf(d, "owner"), "Admin");
  assert.equal(d.members!.filter(m => roleOf(d, m.id) === "Owner").length, 0, "exactly one Owner: the owner record");
  assert.ok(!d.members!.some(m => m.id === "heir"), "the new Owner is not also a member");
  assert.ok(d.devices.every(x => x.ownerId === "owner"), "the devices stay with the person who paired them");
  assert.ok(!d.grants.some(g => g.userId === "owner"));
  assert.deepEqual(d.grants.filter(g => g.userId === "heir").map(g => [g.deviceId, g.access]), [["desk", "user"]], "the new Owner has what they had before, and nothing more");

  // The old Owner's browser stays signed in, as an Admin; they can't hand ownership back or on.
  const session = await (await api("/api/auth/session", "GET", undefined, owner)).json() as { me: { username: string; role: string }; passkeysWork: boolean };
  assert.equal(session.passkeysWork, true);
  const { passkeysWork } = await import("./auth.ts");
  assert.deepEqual([{ tls: true, rpID: "remote.local" }, { tls: false, rpID: "192.168.1.2" }, { tls: false, rpID: "[::1]" }, { tls: false, rpID: "remote.example.com" }].map(passkeysWork), [false, false, false, true]);
  assert.deepEqual([session.me.username, session.me.role], ["owner", "Admin"]);
  assert.equal((await post({ userId: "deputy", confirm: "deputy" })).status, 403);
  // The new Owner signs in with the password they had.
  const login = await fetch(base + "/api/auth/login/password", { method: "POST", headers: { origin, cookie: "", "content-type": "application/json" },
    body: JSON.stringify({ username: "heir", password: PASSWORD }) });
  assert.equal(login.status, 200);
  const newOwner = login.headers.getSetCookie()[0]!.split(";")[0]!;
  assert.equal(((await login.json()) as { me: { role: string } }).me.role, "Owner");
  assert.equal((await api("/api/owner/transfer", "POST", { userId: "deputy", confirm: "deputy" }, newOwner)).status, 403, "signed in with a password alone");
  strongly();
  assert.equal((await api("/api/owner/transfer", "POST", { userId: "deputy", confirm: "deputy" }, newOwner)).status, 200, "and can hand it on again");
  assert.equal(load().owner!.username, "deputy");
  assert.equal(roleOf(load(), "heir"), "Admin");
  // Put it back for the rest of this file.
  const deputyOwner = (await fetch(base + "/api/auth/login/password", { method: "POST", headers: { origin, cookie: "", "content-type": "application/json" },
    body: JSON.stringify({ username: "deputy", password: PASSWORD }) })).headers.getSetCookie()[0]!.split(";")[0]!;
  strongly();
  assert.equal((await api("/api/owner/transfer", "POST", { userId: "owner", confirm: "owner" }, deputyOwner)).status, 200);
  assert.equal(load().owner!.username, "owner");
  owner = cookie(createSession(load().revision));
});

/** A software passkey: what an authenticator signs, enough for the server to verify. */
function authenticator(kind: "manager" | "key") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, "base64url")], [-3, Buffer.from(y!, "base64url")]]));
  const id = randomBytes(32).toString("base64url");
  const hashOf = (data: string | Buffer) => createHash("sha256").update(data).digest();
  let counter = 0;
  return {
    stored: { id, publicKey: Buffer.from(cose).toString("base64url"), counter: 0, kind, name: kind, createdAt: new Date().toISOString() },
    id,
    answer(challenge: string) {
      const client = Buffer.from(JSON.stringify({ type: "webauthn.get", origin, challenge }));
      const auth = Buffer.concat([hashOf("localhost"), Buffer.from([5, 0, 0, 0, ++counter])]);
      const signature = sign("sha256", Buffer.concat([auth, hashOf(client)]), privateKey);
      return { id, rawId: id, type: "public-key", response: { clientDataJSON: client.toString("base64url"), authenticatorData: auth.toString("base64url"), signature: signature.toString("base64url") }, clientExtensionResults: {} };
    },
  };
}

test("a passkey or a security key is only the first step for an account with an authenticator app", async () => {
  const passkey = authenticator("manager"), key = authenticator("key");
  const secret = newSecret();
  const totp = { secret, enabledAt: new Date().toISOString(), lastStep: 0 };
  seed("guarded", { passkeys: [passkey.stored, key.stored], totp });
  seed("plain", { passkeys: [authenticator("manager").stored] });
  const ceremony = (res: Response) => res.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const post = (path: string, body: object, cookieHeader = "") => fetch(base + path, { method: "POST", headers: { origin, cookie: cookieHeader, "content-type": "application/json" }, body: JSON.stringify(body) });

  for (const [method, device] of [["passkey", passkey], ["key", key]] as const) {
    const signedBefore = Object.values(load().sessions).filter(s => s.member === "guarded").length;
    const options = await post("/api/auth/login/options", { username: "guarded", method });
    const prompt = await options.json() as { challenge: string; allowCredentials: { id: string }[] };
    assert.deepEqual(prompt.allowCredentials.map(c => c.id), [device.id], `${method}: only its own kind is offered`);
    const verified = await post("/api/auth/login/verify", device.answer(prompt.challenge), ceremony(options));
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { needsCode: true });
    assert.ok(!verified.headers.getSetCookie().some(c => c.startsWith("__Host-remote_session=") && !c.includes("Max-Age=0")), `${method}: no session before the code`);
    assert.equal(Object.values(load().sessions).filter(s => s.member === "guarded").length, signedBefore, "no new session before the code");
    const wrong = await post("/api/auth/login/code", { code: "000000" }, ceremony(verified));
    assert.equal(wrong.status, 401);
    update(d => { d.members!.find(m => m.username === "guarded")!.totp!.lastStep = 0; });
    const signed = await post("/api/auth/login/code", { code: codeAt(secret, Math.floor(Date.now() / 30000)) }, ceremony(verified));
    assert.equal(signed.status, 200, method);
    assert.equal(((await signed.json()) as { me: { username: string } }).me.username, "guarded");
  }

  // The wrong kind for the button is refused: a passkey can't sign in as a security key.
  const options = await post("/api/auth/login/options", { username: "guarded", method: "key" });
  const prompt = await options.json() as { challenge: string };
  assert.equal((await post("/api/auth/login/verify", passkey.answer(prompt.challenge), ceremony(options))).status, 401);

  // Without an authenticator app, the passkey alone signs in.
  const solo = authenticator("manager");
  update(d => { d.members!.find(m => m.username === "plain")!.passkeys = [solo.stored as never]; });
  const first = await post("/api/auth/login/options", { username: "plain", method: "passkey" });
  const done = await post("/api/auth/login/verify", solo.answer(((await first.json()) as { challenge: string }).challenge), ceremony(first));
  assert.equal(done.status, 200);
  assert.equal(((await done.json()) as { me: { username: string } }).me.username, "plain");
});

test("access can end for any account but the Owner's, shows as a countdown, and ends sessions when it does", async () => {
  const temp = seed("visitor");
  seed("contractor", { role: "Admin" });
  const path = (username: string) => "/api/users/" + username + "/permissions";
  const minutes = 30;
  const before = Date.now();
  assert.equal((await api(path("visitor"), "PUT", { expiresInMinutes: minutes })).status, 204);
  assert.equal((await api(path("contractor"), "PUT", { expiresInMinutes: minutes })).status, 204, "an Admin can have an end date too");
  assert.equal((await api("/api/users/owner/permissions", "PUT", { expiresInMinutes: minutes })).status, 403, "the Owner never can");
  assert.equal((await api(path("visitor"), "PUT", { expiresInMinutes: 0 })).status, 400);
  assert.equal(load().owner!.username, "owner");
  assert.ok(load().members!.find(m => m.id === "visitor")!.expiresAt! >= before + minutes * 60_000 - 1000);

  // The people see it: admins on the users list, the person themself in their own session.
  type Row = { username?: string; expiresAt?: string | null };
  const dashboard = async (as: string) => (await (await api("/api/dashboard", "GET", undefined, as)).json()) as { users: Row[]; me: Row };
  const rows = (await dashboard(owner)).users;
  assert.ok(Date.parse(rows.find(r => r.username === "visitor")!.expiresAt!) > before);
  assert.ok(!rows.find(r => r.username === "owner")?.expiresAt, "no countdown for the Owner");
  assert.ok((await dashboard(temp)).me.expiresAt, "their own countdown");
  assert.equal((await dashboard(owner)).me.expiresAt, null);
  // An Admin can't give a Owner-level change of role, but may end a User's access on a date.
  const deputy = seed("lead", { role: "Admin" });
  assert.equal((await api(path("visitor"), "PUT", { expiresInMinutes: 60 }, deputy)).status, 204);
  assert.equal((await api(path("contractor"), "PUT", { expiresInMinutes: 60 }, deputy)).status, 403, "an Admin can't change another Admin");

  // When it ends the server revokes access and the sessions go with it.
  offset += 61 * 60_000;
  fresh();
  for (let i = 0; i < 50 && load().members?.some(m => m.username === "visitor"); i++) {
    await api("/api/dashboard");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(!load().members?.some(m => m.username === "visitor"), "the account is gone");
  assert.ok(!load().members?.some(m => m.username === "contractor"));
  assert.ok(!load().grants.some(g => g.userId === "visitor"));
  assert.equal((await api("/api/dashboard", "GET", undefined, temp)).status, 401, "their session ended");
  assert.equal(load().owner!.username, "owner");
  const events = await (await api("/api/dashboard")).json() as { events: { text: string }[] };
  assert.ok(events.events.some(e => /Access expired and the account was deleted/.test(e.text)));
  offset -= 61 * 60_000;
});
