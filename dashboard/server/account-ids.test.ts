// Permanent account ids, username changes and account deletion. Servers here run on temporary folders; nothing real is read.
//   - the move from schema 3 (accounts keyed by username) to schema 4 (keyed by a permanent id), on a copy, with a backup
//   - changing a username: unique case-insensitively, old names kept and reserved for 30 days, who may change whose
//   - deleting an account: who may, the typed confirmation, the step-up the person deleting can pass, and what goes with it
//   - file transfer, the terminal and elevated keys need Control, on the server
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

const dir = mkdtempSync(join(tmpdir(), "remote-account-ids-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: file, REMOTE_TEST_HEARTBEAT_MS: "100000" });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession, hashToken, roleOf, ownerUserId, accountByUsername } = await import("./store.ts");
const { hashPassword } = await import("./password.ts");
const { prepareAuthFile, AUTH_SCHEMA, activityFile } = await import("./data-dir.ts");
const { RESERVED_DAYS, RESERVED_MS, usernameProblem, renameAccount } = await import("./accounts.ts");
const { capabilities, permissionsFor } = await import("./permissions.ts");
const { grantPermissions } = await import("./access.ts");
const { records } = await import("./activity.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const PASSWORD = "correct horse battery staple";
const hash = await hashPassword(PASSWORD);

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

update(d => {
  d.owner = { id: "journal-key", userId: "owner-acct", name: "Owner", username: "owner" };
  d.password = { hash, changedAt: new Date().toISOString() };
  d.devices.push({ id: "desk", name: "Desk", type: "laptop", ownerId: "owner-acct", settings: {} });
});
const cookie = (token: string) => "__Host-remote_session=" + token;
const owner = cookie(createSession(load().revision, undefined, "", "", Date.now(), "passkey"));

/** Every dashboard confirmation, done: recent, and by a passkey. */
const confirmAll = (how: "passkey" | "2fa" | "password" = "passkey") =>
  update(d => { for (const s of Object.values(d.sessions)) { s.verifiedAt = Date.now(); s.verifiedWith = how; } });
function api(path: string, method = "GET", body?: object, as = owner) {
  return fetch(base + path, { method, headers: { origin, cookie: as, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}
/** An account with a grant on the desk, signed in. The id is random, as it is for real accounts. */
function seed(username: string, o: { role?: "Admin"; access?: "view" | "user" | "full"; permissions?: Record<string, boolean>; passkey?: boolean } = {}) {
  const id = "id-" + username;
  update(d => {
    (d.members ??= []).push({ id, username, name: username, createdAt: new Date().toISOString(), password: { hash, changedAt: new Date().toISOString() },
      ...(o.role ? { role: o.role } : {}) });
    d.grants.push({ id: "g-" + username, userId: id, deviceId: "desk", access: o.role === "Admin" ? "full" : o.access ?? "user", expiresAt: null,
      inviteUntil: Date.now() + 86400_000, accepted: true, ...(o.role === "Admin" ? { permissions: { clipboard: true, files: true, elevated: true, terminal: true } } : o.permissions ? { permissions: o.permissions } : {}) } as never);
  });
  return { id, cookie: cookie(memberSession(id, undefined, "", "", undefined, o.passkey === false ? "password" : "passkey")) };
}
const stubPasskey = (id: string) => ({ id, name: id, kind: "manager", publicKey: "x", counter: 0, createdAt: new Date().toISOString() }) as never;
const events = async (like: RegExp) => ((await (await api("/api/dashboard")).json()) as { events: { text: string; tag: string }[] }).events.filter(e => like.test(e.text));

test("schema 4 gives every account a permanent id and rekeys what refers to it, on a copy with a backup", () => {
  const copy = join(dir, "legacy", "auth.json");
  mkdirSync(join(dir, "legacy"), { recursive: true });
  const future = Date.now() + 3600_000;
  const legacy = {
    schema: 3, revision: "r", passkeys: [], password: null, totp: null,
    owner: { id: "journal-key", name: "Mina", username: "mina" },
    devices: [{ id: "d1", name: "Desk", type: "laptop", settings: {} }],
    members: [
      { username: "sam", name: "Sam", createdAt: "x", password: { hash: "h", changedAt: "x" } },
      { username: "kim", name: "Kim", role: "Admin", createdAt: "x" },
    ],
    grants: [
      { id: "g1", username: "sam", deviceId: "d1", access: "user", accepted: true, expiresAt: future, inviteUntil: 0 },
      { id: "g2", username: "kim", deviceId: "d1", access: "full", accepted: true, expiresAt: null, inviteUntil: 0, allDevices: true },
      { id: "g3", username: "ghost", deviceId: "d1", access: "view", accepted: true, expiresAt: null, inviteUntil: 0 },
      { id: "g4", username: "mina", deviceId: "d1", access: "full", accepted: true, expiresAt: null, inviteUntil: 0 },
      { id: "g5", username: "", deviceId: "d1", access: "view", digest: "unclaimed", invite: "link", inviteUntil: future, expiresAt: null },
    ],
    sessions: {
      a: { member: "sam", createdAt: 1, expiresAt: future },
      b: { createdAt: 1, expiresAt: future },
      c: { member: "nobody", createdAt: 1, expiresAt: future },
    },
    overrides: [{ grantId: "g1", id: "o1", username: "sam", deviceId: "d1", access: "full", expiresAt: future, createdAt: 1 }, { grantId: "gx", id: "o2", username: "nobody", deviceId: "d1", expiresAt: future, createdAt: 1 }],
  };
  const before = JSON.stringify(legacy);
  writeFileSync(copy, before);
  // The journal from before ids: streams keyed by the username's digest or the Owner's key, sign-ins named only by person.
  const journal = new DatabaseSync(activityFile(copy));
  journal.exec(`CREATE TABLE activity (id TEXT PRIMARY KEY, owner TEXT, time TEXT, user TEXT, tag TEXT, text TEXT, target TEXT, ip TEXT, deviceId TEXT);
    CREATE TABLE streams (id TEXT PRIMARY KEY, owner TEXT, userId TEXT, user TEXT, device TEXT, started INTEGER, ended INTEGER, result TEXT);`);
  const put = journal.prepare("INSERT INTO activity VALUES (?,?,?,?,?,?,?,?,?)");
  put.run("a1", "journal-key", "2026-01-01T00:00:00Z", "Mina", "Sign-in", "Owner signed in", "", "", "");
  put.run("a2", "journal-key", "2026-01-01T00:00:00Z", "sam", "Sign-in", "Member signed in", "", "", "");
  put.run("a3", "journal-key", "2026-01-01T00:00:00Z", "Sam", "Sign-in", "Signed out", "", "", "");
  const stream = journal.prepare("INSERT INTO streams VALUES (?,?,?,?,?,?,?,?)");
  stream.run("s-owner", "journal-key", "journal-key", "Mina", "Desk", 1, 2, "Ended");
  stream.run("s-sam", "journal-key", createHash("sha256").update("sam").digest("base64url"), "Sam", "Desk", 1, 2, "Ended");
  journal.close();

  const backup = prepareAuthFile(copy);
  assert.match(backup, /auth\.json\.backup-3-/, "the schema 3 file is kept before it is changed");
  assert.equal(readFileSync(backup, "utf8"), before, "exactly as it was");
  const data = JSON.parse(readFileSync(copy, "utf8"));
  assert.equal(data.schema, AUTH_SCHEMA);

  const [sam, kim, ghost] = [data.members[0], data.members[1], data.members[2]];
  assert.equal(data.members.length, 3, "someone who held a grant without an account got one");
  assert.equal(ghost.username, "ghost");
  const ids = [data.owner.userId, sam.id, kim.id, ghost.id];
  assert.ok(ids.every((i: unknown) => typeof i === "string" && (i as string).length >= 20), "random, not derived from a name");
  assert.equal(new Set(ids).size, 4);
  assert.equal(data.owner.id, "journal-key", "the server's own key stays");

  const grant = (id: string) => data.grants.find((g: { id: string }) => g.id === id);
  assert.equal(grant("g1").userId, sam.id);
  assert.equal(grant("g2").userId, kim.id);
  assert.equal(grant("g3").userId, ghost.id);
  assert.equal(grant("g4"), undefined, "the device is the Owner's own: no grant");
  assert.equal(grant("g5"), undefined, "an unclaimed invitation is gone");
  assert.ok(data.grants.every((g: { username?: string }) => g.username === undefined), "no grant is keyed by a username any more");
  assert.deepEqual(Object.values(data.sessions).map(s => (s as { member?: string }).member), [sam.id, undefined], "sessions follow the id; an unknown person's goes");
  assert.equal(data.overrides, undefined, "temporary permissions are gone (schema 5)");

  // The journal follows.
  const read = new DatabaseSync(activityFile(copy), { readOnly: true });
  assert.deepEqual(read.prepare("SELECT id, userId FROM streams ORDER BY id").all().map(r => [r.id, r.userId]), [["s-owner", data.owner.userId], ["s-sam", sam.id]]);
  assert.deepEqual(read.prepare("SELECT id, userId FROM activity ORDER BY id").all().map(r => [r.id, r.userId]), [["a1", data.owner.userId], ["a2", sam.id], ["a3", ""]]);
  read.close();

  // Settled: running it again changes nothing, and no second backup is made.
  const settled = readFileSync(copy, "utf8");
  assert.equal(prepareAuthFile(copy), "");
  assert.equal(readFileSync(copy, "utf8"), settled);
  assert.equal(readdirSync(join(dir, "legacy")).filter(f => f.includes(".backup-")).length, 1);
});

test("a username can change, the old one is kept and reserved, and uniqueness ignores case", async () => {
  const sam = seed("sam"), kim = seed("kim");
  const put = (as: string, username: string) => api("/api/account/username", "PUT", { username }, as);
  confirmAll();

  assert.equal((await put(sam.cookie, "Kim")).status, 409, "taken, in any case");
  assert.equal((await put(sam.cookie, "owner")).status, 409, "the Owner's name is taken too");
  assert.equal((await put(sam.cookie, "has space")).status, 400);
  assert.equal((await put(sam.cookie, "sam")).status, 400, "that is already your name");
  assert.equal((await put("", "x-anything")).status, 401);

  const moved = await put(sam.cookie, "Samantha");
  assert.equal(moved.status, 200);
  assert.deepEqual(await moved.json(), { username: "samantha" });
  let d = load();
  const account = d.members!.find(m => m.id === sam.id)!;
  assert.equal(account.username, "samantha");
  assert.deepEqual(account.oldUsernames!.map(o => o.username), ["sam"]);
  assert.equal(d.grants.find(g => g.id === "g-sam")!.userId, sam.id, "grants stay with the id");
  assert.equal(accountByUsername(d, "samantha")?.id, sam.id);
  assert.equal(accountByUsername(d, "sam"), undefined, "sign-in only matches current usernames");
  assert.equal((await api("/api/dashboard", "GET", undefined, sam.cookie)).status, 200, "the session stays");
  assert.ok((await events(/Username changed from sam to samantha/)).length === 1, "History says who became what");
  assert.ok(records("journal-key").events.some(e => /Username changed from sam to samantha/.test(e.text)));

  // Reserved for 30 days: nobody else can take "sam", the account itself can take it back.
  assert.equal(RESERVED_DAYS, 30);
  assert.equal((await put(kim.cookie, "sam")).status, 409, "reserved");
  assert.match(usernameProblem(load(), "sam", kim.id), /recently/);
  assert.equal(usernameProblem(load(), "sam", sam.id), "", "the account may take its own name back");
  const gaveUp = (ago: number) => update(d => { d.members!.find(m => m.id === sam.id)!.oldUsernames![0]!.changedAt = Date.now() - ago; });
  gaveUp(RESERVED_MS - 60_000);
  assert.match(usernameProblem(load(), "sam", kim.id), /recently/, "still reserved just before the end");
  gaveUp(RESERVED_MS + 60_000);
  assert.equal(usernameProblem(load(), "sam", kim.id), "", "free after 30 days");
  assert.equal((await put(kim.cookie, "sam")).status, 200);
  d = load();
  assert.deepEqual(d.members!.find(m => m.id === kim.id)!.oldUsernames!.map(o => o.username), ["kim"]);
  assert.equal(accountByUsername(d, "sam")?.id, kim.id, "the name belongs to someone else now");
  assert.equal(d.members!.find(m => m.id === sam.id)!.oldUsernames![0]!.username, "sam", "the earlier account keeps its history");
  confirmAll();
});

test("who may change whose username: you, the Owner for anyone, an Admin for a User", async () => {
  const user = seed("plain-user"), other = seed("other-user"), admin = seed("the-admin", { role: "Admin" }), admin2 = seed("second-admin", { role: "Admin" });
  confirmAll();
  const put = (id: string, username: string, as: string) => api("/api/users/" + id + "/username", "PUT", { username }, as);
  assert.equal((await put(other.id, "renamed-by-user", user.cookie)).status, 404, "a User has no such route");
  assert.equal((await put(user.id, "renamed-by-admin", admin.cookie)).status, 200, "an Admin renames a User");
  assert.equal((await put(admin2.id, "renamed-admin", admin.cookie)).status, 403, "but not another Admin");
  assert.equal((await put("owner-acct", "renamed-owner", admin.cookie)).status, 403, "nor the Owner");
  assert.equal((await put(admin2.id, "renamed-admin", owner)).status, 200, "the Owner renames anyone");
  assert.equal((await put("nobody", "ignored-name", owner)).status, 404);
  const d = load();
  assert.equal(d.members!.find(m => m.id === user.id)!.username, "renamed-by-admin");
  assert.deepEqual(d.members!.find(m => m.id === user.id)!.oldUsernames!.map(o => o.username), ["plain-user"]);
  assert.ok((await events(/Username changed from plain-user to renamed-by-admin by the-admin/)).length === 1, "History says who did it");

  // The Owner's own name changes the same way, and the Owner is still the Owner.
  const renamed = await api("/api/account/username", "PUT", { username: "mattmir" });
  assert.equal(renamed.status, 200);
  assert.equal(load().owner!.username, "mattmir");
  assert.deepEqual(load().owner!.oldUsernames!.map(o => o.username), ["owner"]);
  assert.equal(roleOf(load(), "owner-acct"), "Owner");
  assert.equal(accountByUsername(load(), "mattmir")?.owner, true);
  assert.equal((await api("/api/dashboard")).status, 200, "their session stays");
  // Without a recent confirmation, a rename asks for one.
  update(d => { for (const s of Object.values(d.sessions)) delete s.verifiedAt; });
  const stale = await api("/api/account/username", "PUT", { username: "mattmir2" });
  assert.equal(stale.status, 403);
  assert.equal(((await stale.json()) as { reverify: boolean }).reverify, true);
  // The same function the command line script uses.
  update(d => { renameAccount(d, "owner-acct", "owner"); });
  assert.equal(load().owner!.username, "owner");
  assert.deepEqual(load().owner!.oldUsernames!.map(o => o.username), ["mattmir"], "taking the old name back leaves the one given up");
  confirmAll();
});

test("deleting an account: who may, the typed confirmation, a passkey or authenticator step-up, and what goes with it", async () => {
  const gone = seed("leaving"), admin = seed("keeper-admin", { role: "Admin" }), another = seed("another-user"), spare = seed("spare-user"), spare2 = seed("spare-user-two");
  confirmAll();
  const del = (id: string, confirm: string, as: string) => api("/api/users/" + id, "DELETE", { confirm }, as);
  const delOwn = (confirm: string, as: string) => api("/api/account", "DELETE", { confirm }, as);

  assert.equal((await del(another.id, "another-user", gone.cookie)).status, 404, "a User can't delete anyone else");
  assert.equal((await del(admin.id, "keeper-admin", another.cookie)).status, 404);
  assert.equal((await del(spare.id, "spare-user", admin.cookie)).status, 204, "an Admin deletes a User");
  // They can't delete another Admin or the Owner.
  const admin2 = seed("other-admin", { role: "Admin" });
  confirmAll();
  assert.equal((await del(admin2.id, "other-admin", admin.cookie)).status, 403);
  assert.equal((await del("owner-acct", "owner", admin.cookie)).status, 403);
  assert.ok(load().members!.some(m => m.id === admin2.id));
  assert.ok(!load().members!.some(m => m.id === spare.id), "an Admin deleted a User");

  // The typed confirmation is the account's current username.
  assert.equal((await del(another.id, "wrong", owner)).status, 400);
  assert.equal((await del(another.id, "", owner)).status, 400);
  assert.ok(load().members!.some(m => m.id === another.id));

  // An Owner with a passkey needs a passkey or an authenticator code; a password alone, or an old confirmation, is not enough.
  update(d => { d.passkeys = [stubPasskey("owner-key")]; });
  confirmAll("password");
  const weak = await del(another.id, "another-user", owner);
  assert.equal(weak.status, 403);
  assert.equal(((await weak.json()) as { reverify: boolean }).reverify, true);
  update(d => { for (const s of Object.values(d.sessions)) { s.verifiedAt = Date.now() - 3600_000; s.verifiedWith = "passkey"; } });
  assert.equal((await del(another.id, "another-user", owner)).status, 403, "an old confirmation is no confirmation");
  assert.ok(load().members!.some(m => m.id === another.id), "nothing was deleted");
  confirmAll("2fa");
  assert.equal((await del(spare2.id, "SPARE-USER-TWO", owner)).status, 204, "an authenticator code is enough, in any case");
  update(d => { d.passkeys = []; });

  // The Owner deletes another account: its sessions end at once, its grants go, History records it.
  assert.equal((await api("/api/dashboard", "GET", undefined, another.cookie)).status, 200);
  confirmAll();
  update(d => d.grants.push({ ...d.grants.find(g => g.userId === another.id)!, id: "also-pending", accepted: false, pendingApproval: true }));
  const removed = await del(another.id, "another-user", owner);
  assert.equal(removed.status, 204);
  assert.equal((await api("/api/dashboard", "GET", undefined, another.cookie)).status, 401, "the session is over");
  let d = load();
  assert.ok(!d.members!.some(m => m.id === another.id));
  assert.ok(!d.grants.some(g => g.userId === another.id));
  assert.ok(!Object.values(d.sessions).some(s => s.member === another.id));
  assert.equal(accountByUsername(d, "another-user"), undefined);
  assert.ok((await events(/Account deleted/)).length >= 1);
  assert.ok(records("journal-key").events.some(e => e.tag === "User" && /Account deleted/.test(e.text) && e.target === "another-user"), "the record names the account");

  // Someone deletes their own account, with a passkey and their username typed; the Owner can't until ownership moves.
  assert.equal((await delOwn("leaving", "")).status, 401, "no session");
  assert.equal((await delOwn("nope", gone.cookie)).status, 400);
  assert.equal((await delOwn("owner", owner)).status, 409, "the Owner transfers ownership first");
  assert.ok(load().owner);
  update(d => { d.members!.find(m => m.id === gone.id)!.passkeys = [stubPasskey("leaving-key")]; });
  const password = cookie(memberSession(gone.id, undefined, "", "", undefined, "password"));
  assert.equal((await delOwn("leaving", password)).status, 403, "with a passkey on the account, a password alone is not enough");
  const own = await delOwn("leaving", gone.cookie);
  assert.equal(own.status, 204);
  assert.ok(!load().members!.some(m => m.id === gone.id));
  assert.equal((await api("/api/dashboard", "GET", undefined, gone.cookie)).status, 401);
  assert.equal(accountByUsername(load(), "leaving"), undefined);
  assert.equal(usernameProblem(load(), "leaving"), "", "a deleted account's name is free again");
  assert.ok((await events(/Account deleted by its owner/)).length === 1);
  d = load();
  assert.equal(d.owner!.username, "owner");
  assert.equal(ownerUserId(d), "owner-acct");
});

/**
 * Deleting an account asks the person deleting for the strongest confirmation their own account can give: a passkey, else
 * a password with an authenticator code, else a password, else (their own account only) nothing beyond the typed username.
 * The account being deleted never matters.
 */
type Kind = "passkey" | "2fa" | "password" | "nothing";
const kinds: Kind[] = ["passkey", "2fa", "password", "nothing"];
/** Sets the sign-in methods of an account, the Owner's or a member's. */
function withMethods(id: string, kind: Kind) {
  update(d => {
    const auth = ownerUserId(d) === id ? d : d.members!.find(m => m.id === id)!;
    auth.passkeys = kind === "passkey" ? [stubPasskey(id + "-key")] : [];
    auth.password = kind === "nothing" ? null : { hash, changedAt: new Date().toISOString() };
    auth.totp = kind === "2fa" ? { secret: "JBSWY3DPEHPK3PXP", enabledAt: new Date().toISOString(), lastStep: 0 } : null;
  });
}
/** How recently and how the session last confirmed. */
function confirmedAs(sessionCookie: string, how?: "passkey" | "2fa" | "password", ageMs = 0) {
  update(d => {
    const s = d.sessions[hashToken(sessionCookie.split("=")[1]!)]!;
    s.verifiedAt = Date.now() - ageMs;
    if (how) s.verifiedWith = how; else delete s.verifiedWith;
  });
}
const OLD = 3600_000;
/** What each kind of account accepts as its confirmation, from the strongest it has. */
const accepts: Record<Kind, { yes: ("passkey" | "2fa" | "password")[]; no: ("passkey" | "2fa" | "password" | undefined)[] }> = {
  passkey: { yes: ["passkey", "2fa"], no: ["password", undefined] },
  "2fa": { yes: ["passkey", "2fa"], no: ["password", undefined] },
  password: { yes: ["passkey", "2fa", "password"], no: [undefined] },
  nothing: { yes: [], no: [] },
};

test("a password alone can't remove the authenticator app, nor a passkey of an account without a password, then delete the account", async () => {
  for (const kind of ["passkey", "2fa"] as const) {
    const me = seed(`strip-${kind}`);
    withMethods(me.id, kind);
    if (kind === "passkey") update(d => {
      const auth = d.members!.find(m => m.id === me.id)!;
      auth.password = null as never;
      auth.passkeys!.push(stubPasskey(me.id + "-spare")); // the last way in can't be removed at all
    });
    confirmedAs(me.cookie, "password");
    const strip = kind === "passkey"
      ? await api(`/api/passkeys/${encodeURIComponent(me.id + "-key")}`, "DELETE", undefined, me.cookie)
      : await api("/api/totp", "DELETE", undefined, me.cookie);
    assert.equal(strip.status, 403, `removing the ${kind} needs a strong confirmation`);
    assert.equal((await api("/api/account", "DELETE", { confirm: me.id.slice(3) }, me.cookie)).status, 403, "and deletion still asks for one");
    assert.ok(load().members!.some(m => m.id === me.id), "nothing was deleted");
    confirmedAs(me.cookie, kind);
    const again = kind === "passkey"
      ? await api(`/api/passkeys/${encodeURIComponent(me.id + "-key")}`, "DELETE", undefined, me.cookie)
      : await api("/api/totp", "DELETE", undefined, me.cookie);
    assert.ok(again.status < 300, `a ${kind} confirmation may remove it (got ${again.status})`);
  }
});

test("a passkey that stopped working can be deleted with the password", async () => {
  const setUp = (name: string, totp = false) => {
    const me = seed(name);
    withMethods(me.id, "passkey");
    update(d => {
      const auth = d.members!.find(m => m.id === me.id)!;
      auth.password = { hash, changedAt: new Date().toISOString() };
      if (totp) auth.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: new Date().toISOString(), lastStep: 0 };
    });
    return { me, remove: () => api(`/api/passkeys/${encodeURIComponent(me.id + "-key")}`, "DELETE", undefined, me.cookie) };
  };
  const { me, remove } = setUp("broken-key");
  for (const [how, age] of [["password", OLD], [undefined, 0]] as const) {
    confirmedAs(me.cookie, how, age);
    const asked = await remove();
    assert.equal(asked.status, 403);
    assert.equal(((await asked.json()) as { reverify?: boolean }).reverify, true, "the dashboard asks instead of sending the person to sign in again");
  }
  confirmedAs(me.cookie, "password");
  assert.equal((await remove()).status, 204);
  assert.deepEqual(load().members!.find(m => m.id === me.id)!.passkeys, []);

  const second = setUp("broken-key-2fa", true);
  confirmedAs(second.me.cookie, "password");
  assert.equal((await second.remove()).status, 403, "with an authenticator app the password needs its code");
  confirmedAs(second.me.cookie, "2fa");
  assert.equal((await second.remove()).status, 204);
});

test("deleting your own account asks for what you have set up, and nothing more", async () => {
  for (const role of [undefined, "Admin"] as const) {
    for (const kind of kinds) {
      const label = `${role ?? "User"} with ${kind}`;
      for (const how of accepts[kind].no) {
        const me = seed(`s-${kind}-${(role ?? "user").toLowerCase()}-${how ?? "none"}`, role ? { role } : {});
        withMethods(me.id, kind);
        confirmedAs(me.cookie, how);
        const refused = await api("/api/account", "DELETE", { confirm: me.id.slice(3) }, me.cookie);
        assert.equal(refused.status, 403, `${label} confirmed with ${how ?? "nothing recorded"}`);
        const body = (await refused.json()) as { reverify?: boolean; proof?: string };
        assert.equal(body.reverify, true);
        assert.equal(body.proof, kind === "password" ? "password" : "strong", "the dashboard learns which confirmation to offer");
        assert.ok(load().members!.some(m => m.id === me.id), "nothing was deleted");
      }
      for (const how of accepts[kind].yes) {
        const me = seed(`y-${kind}-${(role ?? "user").toLowerCase()}-${how}`, role ? { role } : {});
        withMethods(me.id, kind);
        confirmedAs(me.cookie, how);
        const stale = seed(`x-${kind}-${(role ?? "user").toLowerCase()}-${how}`, role ? { role } : {});
        withMethods(stale.id, kind);
        confirmedAs(stale.cookie, how, OLD);
        assert.equal((await api("/api/account", "DELETE", { confirm: stale.id.slice(3) }, stale.cookie)).status, 403, `${label}: an old ${how} confirmation is no confirmation`);
        assert.equal((await api("/api/account", "DELETE", { confirm: me.id.slice(3) }, me.cookie)).status, 204, `${label} confirmed with ${how}`);
        assert.ok(!load().members!.some(m => m.id === me.id));
        assert.equal((await api("/api/dashboard", "GET", undefined, me.cookie)).status, 401, "the session ends");
      }
      if (kind === "nothing") {
        // No password, passkey or authenticator app: the typed username and a recent sign-in are the confirmation.
        const me = seed(`n-${(role ?? "user").toLowerCase()}`, role ? { role } : {});
        withMethods(me.id, "nothing");
        confirmedAs(me.cookie, undefined, OLD);
        assert.equal((await api("/api/account", "DELETE", { confirm: me.id.slice(3) }, me.cookie)).status, 403, `${label}: an old sign-in is not enough`);
        confirmedAs(me.cookie, undefined);
        assert.equal((await api("/api/account", "DELETE", { confirm: "wrong" }, me.cookie)).status, 400, "the username still has to be typed");
        assert.equal((await api("/api/account", "DELETE", { confirm: me.id.slice(3) }, me.cookie)).status, 204, label);
        assert.ok(!load().members!.some(m => m.id === me.id));
        assert.equal((await api("/api/dashboard", "GET", undefined, me.cookie)).status, 401);
      }
    }
  }
  assert.ok((await events(/Account deleted by its owner/)).length > 0, "History records each");
});

test("an Owner or Admin deleting someone else passes the strongest confirmation they have, whatever the other account has", async () => {
  const owned = ownerUserId(load());
  const original = { passkeys: load().passkeys, password: load().password, totp: load().totp };
  try {
    for (const actor of ["Owner", "Admin"] as const) {
      for (const kind of kinds) {
        // The person being deleted may have everything, or nothing: it never changes what the actor is asked for.
        for (const targetKind of ["passkey", "nothing"] as const) {
          const label = `${actor} with ${kind} deleting an account with ${targetKind}`;
          let actorCookie = owner, actorId = owned;
          if (actor === "Admin") {
            const admin = seed(`adm-${kind}-${targetKind}`, { role: "Admin" });
            actorCookie = admin.cookie; actorId = admin.id;
          }
          const setActor = () => actor === "Owner" ? update(d => { Object.assign(d, { passkeys: [], password: null, totp: null }); }) : undefined;
          setActor();
          withMethods(actorId, kind);
          const target = seed(`t-${actor.toLowerCase()}-${kind}-${targetKind}`);
          withMethods(target.id, targetKind);
          const typed = target.id.slice(3);
          const del = (extra: object = {}) => api("/api/users/" + target.id, "DELETE", { confirm: typed, ...extra }, actorCookie);

          for (const how of accepts[kind].no) {
            confirmedAs(actorCookie, how);
            // Whatever the browser claims about itself changes nothing.
            const refused = await del({ noFactors: true, proof: "none", strong: false });
            assert.equal(refused.status, 403, `${label}, confirmed with ${how ?? "nothing recorded"}`);
            assert.ok(load().members!.some(m => m.id === target.id));
          }
          if (kind !== "nothing") {
            confirmedAs(actorCookie, accepts[kind].yes[0], OLD);
            assert.equal((await del()).status, 403, `${label}: an old confirmation`);
          } else {
            confirmedAs(actorCookie, undefined, OLD);
            const refused = await del({ noFactors: false });
            assert.equal(refused.status, 403, `${label}: no method to confirm with, and an old sign-in`);
            assert.equal(((await refused.json()) as { reverify?: boolean }).reverify, undefined, "there is nothing to confirm with, so no prompt");
            confirmedAs(actorCookie, undefined, 0);
          }
          const how = accepts[kind].yes.at(-1);
          if (how) confirmedAs(actorCookie, how);
          assert.equal((await del()).status, 204, `${label}, confirmed with ${how ?? "a recent sign-in"}`);
          assert.ok(!load().members!.some(m => m.id === target.id));
          assert.equal((await api("/api/dashboard", "GET", undefined, target.cookie)).status, 401, "their session ends");
          assert.ok(!load().grants.some(g => g.userId === target.id));
        }
      }
    }
    assert.ok((await events(/^Account deleted$/)).length > 0, "History records each");
    assert.ok(records("journal-key").events.some(e => e.tag === "User" && /^Account deleted$/.test(e.text) && /^t-/.test(String(e.target))), "the record names the account");
  } finally {
    update(d => Object.assign(d, original));
    confirmAll();
  }
});

test("role rules for deleting accounts are unchanged by what anyone has set up", async () => {
  const user = seed("rule-user"), peer = seed("rule-peer"), admin = seed("rule-admin", { role: "Admin" }), admin2 = seed("rule-admin-two", { role: "Admin" });
  for (const id of [user.id, peer.id, admin.id, admin2.id]) withMethods(id, "nothing");
  for (const c of [user, peer, admin, admin2]) confirmedAs(c.cookie, undefined);
  const del = (id: string, as: string) => api("/api/users/" + id, "DELETE", { confirm: id.slice(3) }, as);
  assert.equal((await del(peer.id, user.cookie)).status, 404, "a User can't delete anyone else");
  assert.equal((await del(admin2.id, admin.cookie)).status, 403, "an Admin can't delete an Admin");
  assert.equal((await del("owner-acct", admin.cookie)).status, 403, "or the Owner");
  assert.equal((await api("/api/account", "DELETE", { confirm: "owner" }, owner)).status, 409, "the Owner can't delete their own account");
  assert.equal((await del(peer.id, admin.cookie)).status, 204, "an Admin can delete a User");
});

test("file transfer, the terminal and elevated keys need Control, refused and ignored on the server", async () => {
  // The rule itself.
  const all = { clipboard: true, files: true, elevated: true, terminal: true };
  const grant = (access: "view" | "user" | "full") => ({ id: "x", userId: "u", deviceId: "desk", access, expiresAt: null, inviteUntil: 0, accepted: true, permissions: all }) as never;
  assert.deepEqual(grantPermissions(grant("view")), { clipboard: true, files: false, elevated: false, terminal: false }, "a stored permission on a View Only grant is ignored");
  assert.equal(grantPermissions(grant("user")).files, true);
  assert.equal(grantPermissions(grant("user")).terminal, true);
  assert.equal(grantPermissions(grant("full")).elevated, true);

  const viewer = seed("only-looking", { access: "view" }), controller = seed("controlling", { access: "user" });
  confirmAll();
  const edit = (id: string, body: object) => api("/api/users/" + id + "/permissions", "PUT", body);
  for (const key of ["files", "terminal", "elevated"])
    assert.equal((await edit(viewer.id, { permissions: { [key]: true } })).status, 400, key + " on View Only is refused");
  assert.equal((await edit(viewer.id, { permissions: { clipboard: true } })).status, 204, "the others are fine");
  assert.equal((await edit(controller.id, { permissions: { files: true, terminal: true } })).status, 204);
  assert.equal(grantPermissions(load().grants.find(g => g.userId === controller.id)!).terminal, true);
  // Moving someone to View Only turns them off, and moving back doesn't bring them back by itself.
  assert.equal((await edit(controller.id, { access: "view" })).status, 204);
  const stored = load().grants.find(g => g.userId === controller.id)!;
  assert.equal(stored.access, "view");
  assert.ok(!stored.permissions?.files && !stored.permissions?.terminal && !stored.permissions?.elevated);
  assert.equal((await edit(controller.id, { access: "view", permissions: { files: true } })).status, 400);
  // From the device, too.
  assert.equal((await api("/api/devices/desk/people/" + viewer.id, "PUT", { permissions: { terminal: true } })).status, 400);
  // A stored value in the file (from before the rule) is ignored by every check.
  update(d => { d.grants.find(g => g.userId === viewer.id)!.permissions = { ...all }; });
  const token = viewer.cookie.split("=")[1]!;
  assert.equal(permissionsFor(load(), token, "desk").files, false);
  assert.equal(permissionsFor(load(), token, "desk").terminal, false);
  assert.equal(capabilities(load(), token, "desk", "full").files, false);
  assert.equal(capabilities(load(), token, "desk", "full").elevated, false);
  const state = await (await api("/api/devices/desk/files", "GET", undefined, viewer.cookie)).json() as { available?: boolean };
  assert.notEqual(state.available, true, "no file manager for View Only");
  assert.equal((await api("/api/devices/desk/allowed?action=files", "GET", undefined, viewer.cookie)).status, 403);
  assert.equal((await api("/api/devices/desk/allowed?action=terminal", "GET", undefined, viewer.cookie)).status, 403);
  // An invitation for View Only never carries them.
  const invite = await api("/api/invitations", "POST", { deviceIds: ["desk"], access: "view", delivery: "copy", permissions: all });
  if (invite.status === 201) {
    const grants = load().grants.filter(g => g.access === "view" && g.userId === "" && g.invite);
    assert.ok(grants.every(g => !g.permissions?.files && !g.permissions?.terminal && !g.permissions?.elevated));
  }
});
