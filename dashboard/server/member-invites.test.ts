// Invitations: an optional PIN (hashed, three wrong guesses revoke the link), device restriction, a ten minute life,
// and accounts whose username and password the invited person chooses while accepting. Nothing is ever mailed.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-member-invites-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: file });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { codeAt } = await import("./totp.ts");
const { PIN_TRIES, INVITE_MS } = await import("./invites.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  for (const id of ["desk", "den", "lab"]) d.devices.push({ id, name: id, type: "laptop", ownerId: "owner", settings: {} });
});
const owner = "__Host-remote_session=" + createSession(load().revision);
const idOf = (username: string) => load().members!.find(m => m.username === username)?.id ?? "";

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, method = "GET", body?: object, cookie = owner) {
  // The dashboard's "Confirm it's you" step-up, done.
  if (method !== "GET") update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  return fetch(base + path, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

const pins = new Map<string, string>();
async function invite(body: object) {
  const response = await api("/api/invitations", "POST", { access: "user", delivery: "copy", ...body });
  assert.equal(response.status, 201, await response.clone().text());
  const { url, pin } = await response.json() as { url: string; pin: string };
  const token = new URL(url).hash.slice(1);
  pins.set(token, pin);
  return { token, grants: load().grants.filter(g => g.digest && g.digest === load().grants.at(-1)!.digest) };
}

const register = (token: string, fields: Record<string, string>) =>
  api("/api/member/register", "POST", { token, pin: pins.get(token), name: "New Person", password: "correct horse battery", ...fields }, "");

test("an invitation is a link to copy, valid for ten minutes, and an address is never taken or mailed", async () => {
  assert.equal(INVITE_MS, 10 * 60_000);
  const before = Date.now();
  const response = await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["desk"] });
  assert.equal(response.status, 201);
  const made = await response.json() as { url: string; expiresAt: string };
  assert.ok(Math.abs(Date.parse(made.expiresAt) - (before + INVITE_MS)) < 5000, "ten minutes from now");
  assert.ok(load().grants.filter(g => g.digest).every(g => g.inviteUntil - before <= INVITE_MS + 5000));
  // The address field of the old flow, and any way of sending one, are refused or ignored.
  assert.equal((await api("/api/invitations", "POST", { access: "user", delivery: "email", deviceIds: ["desk"] })).status, 400);
  assert.equal((await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["desk"], email: "a@example.test" })).status, 201);
  assert.ok(!readFileSync(file, "utf8").includes("a@example.test"));
  // After ten minutes the link no longer opens.
  const token = new URL(made.url).hash.slice(1);
  assert.deepEqual(await (await api("/api/invitations/preview", "POST", { token }, "")).json(), { pin: true, pinTries: 0 });
  update(d => { for (const g of d.grants) if (g.digest) g.inviteUntil = Date.now() - 1; });
  assert.equal((await api("/api/invitations/preview", "POST", { token }, "")).status, 403);
  assert.equal((await register(token, { username: "toolate" })).status, 403);
  update(d => { d.grants = d.grants.filter(g => !g.digest); });
});

test("a PIN is stored only as a hash and three wrong guesses revoke the invitation", async () => {
  assert.equal((await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["desk"], pin: "12345" })).status, 400);
  assert.equal((await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["desk"], pin: "12-456" })).status, 400);
  const { token, grants } = await invite({ deviceIds: ["desk"] });
  assert.match(grants[0]!.pin!, /^scrypt\$/);
  const saved = readFileSync(file, "utf8");
  assert.ok(!saved.includes(pins.get(token)!));
  assert.deepEqual(await (await api("/api/invitations/preview", "POST", { token }, "")).json(), { pin: true, pinTries: 0 });

  for (let i = 1; i < PIN_TRIES; i++) {
    const wrong = await register(token, { username: "guess", pin: "ZZZZZ" + i });
    assert.equal(wrong.status, 403);
    assert.match((await wrong.json() as { error: string }).error, /PIN/);
    assert.equal(load().grants.find(g => g.id === grants[0]!.id)?.pinTries, i);
    assert.deepEqual(await (await api("/api/invitations/preview", "POST", { token }, "")).json(), { pin: true, pinTries: i });
  }
  const last = await register(token, { username: "guess", pin: "ZZZZZZ" });
  assert.equal(last.status, 403);
  assert.match((await last.json() as { error: string }).error, /Too many/);
  assert.ok(!load().grants.some(g => g.id === grants[0]!.id), "revoked");
  // Even the right PIN can't use it now.
  assert.equal((await register(token, { username: "guess", pin: "AB12CD" })).status, 403);
  assert.ok(!load().members?.some(m => m.username === "guess"));
});

test("a right PIN, in any case, resets the count and lets the first account claim the link", async () => {
  const { token, grants } = await invite({ deviceIds: ["den"] });
  assert.equal((await register(token, { username: "pinned", pin: "000000" })).status, 403);
  const response = await register(token, { username: "pinned", pin: pins.get(token)!.toLowerCase() });
  assert.equal(response.status, 200);
  const grant = load().grants.find(g => g.id === grants[0]!.id)!;
  assert.equal(grant.userId, idOf("pinned"));
  assert.ok(grant.pendingApproval && !grant.digest && !grant.pin && grant.pinTries === undefined);
  // Single use: nobody else can claim it, PIN or not.
  assert.equal((await register(token, { username: "second", pin: "QW12ER" })).status, 403);
});

test("a link for several devices binds to the first account made from it; that account signs in by password", async () => {
  const { token, grants } = await invite({ deviceIds: ["desk", "den", "lab"] });
  assert.deepEqual(grants.map(g => g.deviceId).sort(), ["den", "desk", "lab"]);
  assert.ok(grants.every(g => g.userId === "" && g.invite === grants[0]!.invite));
  assert.deepEqual(await (await api("/api/invitations/preview", "POST", { token }, "")).json(), { pin: true, pinTries: 0 });
  // Weak passwords, invalid usernames and taken usernames are refused before anything is spent.
  for (const bad of ["ab", "has space", "x".repeat(40), "-leading", "UPPER CASE", "a@b.test"])
    assert.equal((await register(token, { username: bad })).status, 400, bad);
  assert.equal((await register(token, { username: "fresh", password: "short" })).status, 400);
  assert.equal((await register(token, { username: "owner" })).status, 409);
  assert.equal((await register(token, { username: "pinned" })).status, 409);
  const response = await register(token, { username: "Fresh", name: "Fresh Person" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { pendingApproval: true });
  const member = cookieOf(response);
  const account = load().members!.find(m => m.username === "fresh")!;
  assert.equal(account.name, "Fresh Person");
  assert.match(account.password!.hash, /^scrypt\$/);
  assert.ok(!readFileSync(file, "utf8").includes("correct horse battery"));
  assert.ok(load().grants.filter(g => g.userId === idOf("fresh")).every(g => g.pendingApproval && !g.accepted));
  // An account, but no device until the owner approves.
  const session = await (await api("/api/auth/session", "GET", undefined, member)).json() as { me: { name: string; role: string; pendingApproval: boolean } };
  assert.deepEqual([session.me.name, session.me.role], ["Fresh Person", "User"]);
  assert.equal(session.me.pendingApproval, true);
  for (const [path, method, body] of [
    ["/api/dashboard", "GET", undefined], ["/api/member/account", "GET", undefined],
    ["/api/auth/settings", "GET", undefined], ["/api/unknown", "GET", undefined],
    ["/api/passkeys/options", "POST", {}], ["/api/auth/login/options", "POST", {}],
    ["/api/invitations/preview", "POST", { token }], ["/api/preferences", "PUT", { theme: "light" }],
  ] as const) {
    const denied = await api(path, method, body, member);
    assert.equal(denied.status, 403, path);
    assert.equal((await denied.json() as { pendingApproval: boolean }).pendingApproval, true);
  }
  assert.equal((await api("/api/auth/logout", "POST", {}, member)).status, 204);
  assert.equal((await api("/api/dashboard", "GET", undefined, member)).status, 401);
  const waiting = cookieOf(await api("/api/auth/login/password", "POST", { username: "fresh", password: "correct horse battery" }, ""));
  for (const g of grants) assert.equal((await api("/api/invitations/" + g.id + "/approve", "POST", { userId: idOf("fresh") })).status, 204);
  assert.equal((await api("/api/dashboard", "GET", undefined, waiting)).status, 200);

  const login = (password: string) => api("/api/auth/login/password", "POST", { username: "fresh", password }, "");
  assert.equal((await login("wrong password here")).status, 401);
  const signedIn = await login("correct horse battery");
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json() as { me: { role: string } }).me.role, "User");
  const dashboard = await (await api("/api/dashboard", "GET", undefined, cookieOf(signedIn))).json() as { devices: { id: string }[] };
  assert.deepEqual(dashboard.devices.map(d => d.id).sort(), ["den", "desk", "lab"]);
});

test("device restriction, and a signed-in User claiming another invitation", async () => {
  assert.equal((await api("/api/invitations", "POST", { access: "user", delivery: "copy", deviceIds: ["nowhere"] })).status, 403, "the same answer as for a device that isn't theirs to share");
  const { token, grants } = await invite({ deviceIds: ["lab", "desk", "lab"] });
  assert.deepEqual(grants.map(g => g.deviceId).sort(), ["desk", "lab"]);
  assert.equal((await register(token, { username: "bound" })).status, 200);
  assert.ok(load().grants.filter(g => g.userId === idOf("bound")).every(g => ["desk", "lab"].includes(g.deviceId)));
  // An existing member accepts a link while signed in, with its PIN.
  const signedIn = await api("/api/auth/login/password", "POST", { username: "bound", password: "correct horse battery" }, "");
  const member = cookieOf(signedIn);
  const second = await invite({ deviceIds: ["den"] });
  assert.equal((await api("/api/invitations/accept", "POST", { token: second.token, pin: pins.get(second.token) }, member)).status, 403, "a pending account cannot claim another invitation");
  assert.equal((await api("/api/invitations/" + grants[0]!.id + "/approve", "POST", { userId: idOf("bound") })).status, 204);
  assert.equal((await api("/api/invitations/accept", "POST", { token: second.token, pin: "777778" }, member)).status, 403);
  assert.equal((await api("/api/invitations/accept", "POST", { token: second.token, pin: pins.get(second.token) }, member)).status, 200);
  assert.equal(load().grants.find(g => g.id === second.grants[0]!.id)!.userId, idOf("bound"));
});

test("members change their own name and password; the owner has no member account", async () => {
  const login = (password: string) => api("/api/auth/login/password", "POST", { username: "bound", password }, "");
  const previous = load().members!.find(m => m.username === "bound")!.password!.hash;
  const member = cookieOf(await login("correct horse battery"));
  const other = cookieOf(await login("correct horse battery"));
  assert.equal((await api("/api/member/account", "GET", undefined, owner)).status, 404);
  assert.equal((await api("/api/member/account", "GET", undefined, "")).status, 401);
  const account = await (await api("/api/member/account", "GET", undefined, member)).json() as { username: string; password: object | null };
  assert.equal(account.username, "bound");
  assert.ok(account.password);
  assert.equal((await api("/api/member/profile", "PATCH", { name: "Bound Person" }, member)).status, 200);
  assert.equal(load().members!.find(m => m.username === "bound")!.name, "Bound Person");
  assert.equal((await api("/api/member/password", "PUT", { current: "not my password", next: "another long password" }, member)).status, 401);
  assert.equal((await api("/api/member/password", "PUT", { current: "correct horse battery", next: "another long password" }, member)).status, 200);
  // Finish a password login whose verification started before rotation.
  assert.throws(() => memberSession("bound", undefined, "", "", previous), { status: 401 });
  // Other browsers of that account sign out; this one stays.
  assert.equal((await api("/api/member/account", "GET", undefined, other)).status, 401);
  assert.equal((await api("/api/member/account", "GET", undefined, member)).status, 200);
  assert.equal((await login("correct horse battery")).status, 401);
  assert.equal((await login("another long password")).status, 200);
});

test("a username is claimed by the first account and can't be taken while its account or pending access exists", async () => {
  const { token } = await invite({ deviceIds: ["desk"] });
  const first = await register(token, { username: "claimed" });
  assert.equal(first.status, 200);
  const next = await invite({ deviceIds: ["lab"] });
  assert.equal((await register(next.token, { username: "Claimed" })).status, 409, "case doesn't make a different username");
  assert.equal((await register(next.token, { username: "claimed2" })).status, 200);
  // An account has a name and a username; people can change the name, never the username.
  const mine = cookieOf(first);
  const profile = await api("/api/member/profile", "PATCH", { name: "Someone Else", username: "other" }, mine);
  assert.equal(profile.status, 403, "still waiting for approval");
  const record = load().members!.find(m => m.username === "claimed")!;
  assert.equal(record.username, "claimed");
});

test("denying the last grant frees the username and signs the person out", async () => {
  const username = "denied";
  const { token, grants } = await invite({ deviceIds: ["lab", "desk"] });
  const cookie = cookieOf(await register(token, { username }));
  assert.equal((await api("/api/invitations/" + grants[0]!.id, "DELETE")).status, 409);
  update(d => { for (const s of Object.values(d.sessions)) if (!s.member) s.verifiedWith = "passkey"; });
  assert.equal((await api("/api/users/" + idOf(username), "DELETE", { confirm: username })).status, 204);
  assert.ok(!load().grants.some(g => grants.some(old => old.id === g.id)));
  assert.equal((await api("/api/member/account", "GET", undefined, cookie)).status, 401);
  const again = await invite({ deviceIds: ["lab"] });
  assert.equal((await register(again.token, { username })).status, 200, "the username is free again");
});

test("an invitation without devices makes an account, and says so on purpose", async () => {
  for (const scope of [{}, { allDevices: true }, { deviceIds: "desk" }, { deviceIds: [""] }])
    assert.equal((await api("/api/invitations", "POST", { delivery: "copy", access: "user", ...scope })).status, 400, "the list is always given");
  assert.equal((await api("/api/invitations", "POST", { delivery: "copy", access: "user", deviceIds: ["desk", "gone"] })).status, 403);
  assert.equal((await api("/api/invitations", "POST", { delivery: "copy", access: "full", deviceIds: ["desk"] })).status, 400, "Administrative access is for Admins");

  const { token } = await invite({ deviceIds: [], hours: 3 });
  const member = cookieOf(await register(token, { username: "nodevices" }));
  const id = idOf("nodevices");
  assert.ok(load().members!.find(m => m.id === id)!.waiting);
  assert.ok(!load().grants.some(g => g.userId === id));
  type Board = { waiting: number; devices: object[]; users: { accountId: string; pendingApproval?: boolean; canApprove?: boolean }[] };
  const board = async (as = owner) => (await (await api("/api/dashboard", "GET", undefined, as)).json()) as Board;
  const before = await board();
  assert.ok(before.waiting >= 1);
  const row = before.users.find(u => u.accountId === id)!;
  assert.deepEqual([row.pendingApproval, row.canApprove], [true, true]);
  // Approved by the account's id: they are in, for as long as the invitation said, with no device.
  assert.equal((await api("/api/invitations/" + id + "/approve", "POST", { userId: id })).status, 204);
  assert.equal((await board()).waiting, before.waiting - 1);
  assert.deepEqual((await board(member)).devices, []);
  const end = load().members!.find(m => m.id === id)!.expiresAt!;
  assert.ok(Math.abs(end - Date.now() - 3 * 3600_000) < 10_000);
  // Someone with an account gets nothing from another empty invitation, and it isn't spent on them.
  const empty = await invite({ deviceIds: [] });
  assert.equal((await api("/api/invitations/accept", "POST", { token: empty.token, pin: pins.get(empty.token) }, member)).status, 403);
  assert.equal((await register(empty.token, { username: "nodevices2" })).status, 200);
});

test("declining a request removes it, and a new person's account with the last one", async () => {
  const { token, grants } = await invite({ deviceIds: ["lab", "desk"] });
  const cookie = cookieOf(await register(token, { username: "declined" }));
  const id = idOf("declined");
  const decline = (request: string, userId = id, as = owner) => api("/api/grants/" + request + "/decline", "POST", { userId }, as);
  assert.equal((await decline(grants[0]!.id, "someone-else")).status, 403, "the account is named, so an old page never decides about another");
  assert.equal((await decline(grants[0]!.id, id, cookie)).status, 403, "not by themselves");
  assert.equal((await decline(grants[0]!.id)).status, 204);
  assert.ok(load().members!.some(m => m.id === id), "still waiting for the other device");
  assert.equal((await decline(grants[1]!.id)).status, 204);
  assert.ok(!load().members!.some(m => m.id === id));
  assert.equal((await api("/api/auth/settings", "GET", undefined, cookie)).status, 401);
  assert.equal((await decline(id)).status, 403, "nothing is left to decline");

  // Someone who already has an account keeps it, and what they had.
  const member = cookieOf(await api("/api/auth/login/password", "POST", { username: "fresh", password: "correct horse battery" }, ""));
  update(d => { d.grants = d.grants.filter(g => g.userId !== idOf("fresh") || g.deviceId !== "lab"); });
  const more = await invite({ deviceIds: ["lab"] });
  assert.equal((await api("/api/invitations/accept", "POST", { token: more.token, pin: pins.get(more.token) }, member)).status, 200);
  assert.equal((await decline(idOf("fresh"), idOf("fresh"))).status, 204);
  assert.deepEqual(load().grants.filter(g => g.userId === idOf("fresh")).map(g => g.deviceId).sort(), ["den", "desk"]);
});

test("the owner's username can't be changed or shadowed by an invitation", async () => {
  assert.equal((await api("/api/profile", "PATCH", { name: "Owner", username: "bound" })).status, 200);
  assert.equal(load().owner!.username, "owner");
  const { token } = await invite({ deviceIds: ["desk"] });
  assert.equal((await register(token, { username: "owner" })).status, 409);
  assert.equal((await register(token, { username: "bound" })).status, 409);
});

test("five concurrent failures spend only three attempts and a fresh invitation works", async () => {
  const { token } = await invite({ deviceIds: ["desk"] });
  const results = await Promise.all(["WRONG1", "WRONG2", "WRONG3", "WRONG4", "WRONG5"]
    .map((pin, i) => register(token, { username: "parallel" + i, pin })));
  const errors = await Promise.all(results.map(r => r.json() as Promise<{ pinTries?: number }>));
  assert.deepEqual(errors.flatMap(e => e.pinTries ?? []).sort(), [1, 2, 3]);
  assert.equal((await register(token, { username: "parallel" })).status, 403);
  const fresh = await invite({ deviceIds: ["desk"] });
  assert.notEqual(pins.get(fresh.token), pins.get(token));
  assert.equal((await register(fresh.token, { username: "parallel", pin: pins.get(token)! })).status, 403);
  assert.equal((await register(fresh.token, { username: "parallel" })).status, 200);
});

test("an invited user enrolls their own authenticator and needs its code at sign-in", async () => {
  const username = "temporary-factor";
  const { token, grants } = await invite({ deviceIds: ["lab"], hours: 2 });
  const first = cookieOf(await register(token, { username }));
  assert.equal((await api("/api/invitations/" + grants[0]!.id + "/approve", "POST", { userId: idOf(username) })).status, 204);
  const settings = async (as: string) => (await api("/api/auth/settings", "GET", undefined, as)).json() as Promise<{ totp: unknown; passkeys: unknown[] }>;
  const other = "__Host-remote_session=" + memberSession(idOf(username));
  const start = async () => {
    const response = await api("/api/totp/setup", "POST", {}, first);
    assert.equal(response.status, 200);
    return { setupCookie: cookieOf(response), secret: (await response.json() as { secret: string }).secret };
  };
  const session = await (await api("/api/auth/session", "GET", undefined, first)).json() as { me: { role: string } };
  assert.equal(session.me.role, "User");
  for (const kind of ["passkey", "key"]) {
    const options = await api("/api/passkeys/options", "POST", { kind }, first);
    assert.equal(options.status, 200);
    const body = await options.json() as { user: { name: string }; authenticatorSelection: { authenticatorAttachment?: string } };
    assert.equal(body.user.name, username);
    assert.equal(body.authenticatorSelection.authenticatorAttachment, kind === "key" ? "cross-platform" : undefined);
  }
  const step = Math.floor(Date.now() / 30000);
  let { setupCookie, secret } = await start();
  assert.equal((await api("/api/totp/verify", "POST", { code: codeAt(secret, step - 1) }, other + "; " + setupCookie)).status, 403);
  ({ setupCookie, secret } = await start());
  assert.equal((await api("/api/totp/verify", "POST", { code: codeAt(secret, step - 1) }, first + "; " + setupCookie)).status, 200);
  assert.ok((await settings(first)).totp);
  assert.equal((await settings(owner)).totp, null);
  const login = await api("/api/auth/login/password", "POST", { username, password: "correct horse battery" }, "");
  assert.deepEqual(await login.json(), { needsCode: true });
  const codeCookie = cookieOf(login);
  assert.equal((await api("/api/auth/login/code", "POST", { code: codeAt(secret, step - 1) }, codeCookie)).status, 401, "enrollment code cannot be replayed");
  const verified = await api("/api/auth/login/code", "POST", { code: codeAt(secret, step) }, codeCookie);
  assert.equal(verified.status, 200);
  assert.equal((await api("/api/totp", "DELETE", undefined, cookieOf(verified))).status, 200);
  assert.equal((await settings(first)).totp, null);
});
