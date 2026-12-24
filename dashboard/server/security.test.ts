// Regressions for the dev-cycle security review (security-review-opus.md): sign-in limits under concurrency (M1),
// a shared budget for authenticator codes (M2), fresh verification before lasting access (M3, I2), elevated keys as
// opt-in (L8), the return path after single sign-on (L1), pairing limits by network (L5) and where a pairing came
// from (L7). Direct Wake-on-LAN (L6) is covered in wake.test.ts.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const dir = mkdtempSync(join(tmpdir(), "remote-security-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
// Trusting X-Forwarded-For lets the tests connect "from" any address.
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: file, REMOTE_DATA_DIR: dir, REMOTE_TRUST_PROXY: "1" });
const { createApp } = await import("./app.ts");
const { issueCode, pairDevice, redeem } = await import("./pair-for-tests.ts");
const { createSession, load, memberSession, update } = await import("./store.ts");
const { safeNext } = await import("./http.ts");
const { capabilities } = await import("./permissions.ts");
const { grantPermissions } = await import("./access.ts");
const { codeAt, newSecret } = await import("./totp.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const ws = base.replace("http:", "ws:");
const username = "owner";
const password = "temporary test password";
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
/** Past every sign-in and pairing window. */
const later = () => { offset += 16 * 60_000; };

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, method = "GET", body?: object, cookie: string = owner, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + path, { method, redirect: "manual", headers: { origin, cookie, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
}
const firstCookie = (res: Response) => res.headers.getSetCookie()[0]!.split(";")[0]!;

// Trusting a proxy turns off the local exemption, so creating the Owner needs the setup code (setup-secret.ts).
const { ensureSetupSecret } = await import("./setup-secret.ts");
const setup = await api("/api/auth/setup/password", "POST", { name: "Owner", username, password, setupCode: ensureSetupSecret(dir) }, "");
assert.equal(setup.status, 200);
const owner = firstCookie(setup);
const stale = () => update(d => { for (const s of Object.values(d.sessions)) delete s.verifiedAt; });
const fresh = () => update(d => { for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });

/** An open enrollment socket from this address, as a Remote Connect about to redeem a code. */
async function enroll(from?: string) {
  const socket = new WebSocket(ws + "/api/enroll", { headers: from ? { "x-forwarded-for": from } : {} });
  await once(socket, "open");
  return { socket };
}

async function refusedUpgrade(from: string) {
  const socket = new WebSocket(ws + "/api/enroll", { headers: { "x-forwarded-for": from } });
  const [error] = await once(socket, "error", { signal: AbortSignal.timeout(3000) });
  assert.match(String(error), /429/);
}

async function pair(name = "Lab") {
  fresh();
  return (await pairDevice(base, origin, owner, name)).deviceId;
}

async function expectReverify(res: Response) {
  assert.equal(res.status, 403);
  assert.equal((await res.json() as { reverify?: boolean }).reverify, true);
}

test("simultaneous wrong passwords count against the limit before any of them is checked (M1)", async () => {
  later();
  const tries = await Promise.all(Array.from({ length: 30 }, () => api("/api/auth/login/password", "POST", { username, password: "wrong guess" }, "")));
  const statuses = tries.map(r => r.status);
  const checked = statuses.filter(s => s === 401).length;
  assert.ok(checked <= 10, `at most the limit are checked, got ${checked}`);
  assert.equal(statuses.filter(s => s === 429).length, 30 - checked, "the rest are refused");
  assert.equal((await api("/api/auth/login/password", "POST", { username, password }, "")).status, 429, "the limit now holds for the right password too");
  later();
  assert.equal((await api("/api/auth/login/password", "POST", { username, password }, "")).status, 200);
});

test("wrong authenticator codes share one budget across sign-ins, and new code steps stop while it is spent (M2)", async () => {
  later();
  const secret = newSecret();
  update(d => { d.totp = { secret, enabledAt: new Date().toISOString(), lastStep: -1 }; });
  const start = async () => {
    const res = await api("/api/auth/login/password", "POST", { username, password }, "");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { needsCode: true });
    return firstCookie(res);
  };
  const guess = (ceremony: string, code = "000000") => api("/api/auth/login/code", "POST", { code }, ceremony);
  const step = Math.floor(Date.now() / 30_000);
  const valid = new Set([-1, 0, 1].map(d => codeAt(secret, step + d)));
  const wrong = ["000000", "111111", "222222", "333333"].find(c => !valid.has(c))!;
  // Two ceremonies of four wrong codes each, and a ninth: under one ceremony's own limit of five every time.
  for (let round = 0; round < 2; round++) {
    const ceremony = await start();
    for (let i = 0; i < 4; i++) assert.equal((await guess(ceremony, wrong)).status, 401);
  }
  const waiting = await start();
  const other = await start();
  assert.equal((await guess(other, wrong)).status, 401);
  // The tenth wrong code spends the budget.
  assert.equal((await guess(other, wrong)).status, 401);
  const right = codeAt(secret, Math.floor(Date.now() / 30_000));
  assert.equal((await guess(waiting, right)).status, 429, "even the right code waits while the budget is spent");
  const refused = await api("/api/auth/login/password", "POST", { username, password }, "");
  assert.equal(refused.status, 429, "no new code step starts");
  assert.match((await refused.json() as { error: string }).error, /authenticator/i);
  later();
  const ceremony = await start();
  assert.equal((await guess(ceremony, codeAt(secret, Math.floor(Date.now() / 30_000)))).status, 200);
  update(d => { d.totp = null; });
});

test("wrong authenticator codes are limited per network, so one network can't lock the owner out, under an account ceiling (I-5)", async () => {
  later();
  const { codeLimits } = await import("./reverify.ts");
  const secret = newSecret();
  update(d => { d.totp = { secret, enabledAt: new Date().toISOString(), lastStep: -1 }; });
  const from = (ip: string) => ({ "x-forwarded-for": ip });
  const start = (ip: string) => api("/api/auth/login/password", "POST", { username, password }, "", from(ip));
  const guess = (ceremony: string, ip: string, code: string) => api("/api/auth/login/code", "POST", { code }, ceremony, from(ip));
  const step = Math.floor(Date.now() / 30_000);
  const valid = new Set([-1, 0, 1].map(d => codeAt(secret, step + d)));
  const wrong = ["000000", "111111", "222222", "333333"].find(c => !valid.has(c))!;
  /** `n` wrong codes from `ip`, at most four a sign-in so no sign-in's own limit is reached. */
  const spend = async (ip: string, n: number) => {
    while (n > 0) {
      const res = await start(ip);
      assert.equal(res.status, 200);
      const ceremony = firstCookie(res);
      for (let i = 0; i < Math.min(4, n); i++) assert.equal((await guess(ceremony, ip, wrong)).status, 401);
      n -= 4;
    }
  };
  const perAccount = codeLimits.perAccount;
  try {
    const attacker = "2001:db8:5:1::10";
    await spend(attacker, codeLimits.perNetwork);
    assert.equal((await start(attacker)).status, 429, "this network's budget is spent");
    assert.equal((await start("2001:db8:5:1::99")).status, 429, "the same /64 shares it");
    // The owner, elsewhere, still signs in with their code.
    const owner = await start("2001:db8:5:2::1");
    assert.equal(owner.status, 200);
    assert.equal((await guess(firstCookie(owner), "2001:db8:5:2::1", codeAt(secret, Math.floor(Date.now() / 30_000)))).status, 200);
    // Across networks, the account's ceiling still applies.
    codeLimits.perAccount = codeLimits.perNetwork + 4;
    await spend("198.51.100.7", 4);
    const refused = await start("203.0.113.9");
    assert.equal(refused.status, 429, "the account's limit is reached from every network");
    assert.match((await refused.json() as { error: string }).error, /authenticator/i);
  } finally {
    codeLimits.perAccount = perAccount;
    update(d => { d.totp = null; });
  }
});

test("actions that create lasting access need a fresh verification; narrowing ones don't (M3)", { timeout: 15000 }, async () => {
  later();
  const deviceId = await pair("Desk");
  const memberEmail = "member";
  const idOf = (username: string) => load().members!.find(m => m.username === username)!.id;

  // Invitations.
  stale();
  const invite = { deviceIds: [deviceId], access: "user", delivery: "copy" };
  const before = load().grants.length;
  await expectReverify(await api("/api/invitations", "POST", invite));
  assert.equal(load().grants.length, before, "nothing was created");
  fresh();
  const made = await api("/api/invitations", "POST", invite);
  assert.equal(made.status, 201);
  const { url, pin } = await made.json() as { url: string; pin: string };
  const token = new URL(url).hash.slice(1);
  assert.equal((await api("/api/member/register", "POST", { token, pin, name: "Member", username: memberEmail, password: "correct horse battery" }, "")).status, 200);

  // Approval of a claimed invitation.
  const grantId = load().grants.find(g => g.userId === idOf(memberEmail))!.id;
  stale();
  await expectReverify(await api(`/api/invitations/${grantId}/approve`, "POST", { userId: idOf(memberEmail) }));
  assert.equal(load().grants.find(g => g.id === grantId)!.accepted, undefined);
  fresh();
  assert.equal((await api(`/api/invitations/${grantId}/approve`, "POST", { userId: idOf(memberEmail) })).status, 204);

  // Grant permissions: turning one on needs it, turning one off doesn't.
  stale();
  const person = `/api/devices/${deviceId}/people/${idOf(memberEmail)}`;
  await expectReverify(await api(person, "PUT", { permissions: { files: true } }));
  assert.equal(grantPermissions(load().grants.find(g => g.id === grantId)!).files, false);
  assert.equal((await api(person, "PUT", { permissions: { clipboard: false } })).status, 204, "narrowing is free");
  assert.equal((await api(person, "PUT", { permissions: { files: false } })).status, 204, "unchanged is not widening");
  assert.equal((await api(person, "PUT", { expiresInMinutes: 5 })).status, 204, "ending sooner is free");
  await expectReverify(await api(person, "PUT", { expiresInMinutes: 50 }));
  await expectReverify(await api(person, "PUT", { expiresInMinutes: null }));
  fresh();
  assert.equal((await api(person, "PUT", { permissions: { files: true, clipboard: true }, expiresInMinutes: null })).status, 204);
  stale();
  // Handing a device over is lasting access for someone else.
  update(d => { d.members!.push({ id: "next-owner", username: "next-owner", name: "Next", role: "Admin", createdAt: new Date().toISOString() }); });
  await expectReverify(await api(`/api/devices/${deviceId}/owner`, "POST", { accountId: "next-owner", keepAccess: true }));
  assert.ok(!load().devices.some(d => d.ownerId === "next-owner"));

  // Device policy: blocking or requiring approval is free; allowing or dropping approval isn't.
  assert.equal((await api(`/api/devices/${deviceId}/policy`, "PUT", { requireApproval: true, privacy: { files: false } })).status, 204);
  await expectReverify(await api(`/api/devices/${deviceId}/policy`, "PUT", { privacy: { files: true } }));
  await expectReverify(await api(`/api/devices/${deviceId}/policy`, "PUT", { requireApproval: false }));
  assert.equal((await api(`/api/devices/${deviceId}/policy`, "PUT", { privacy: { audio: false } })).status, 204);
  fresh();
  assert.equal((await api(`/api/devices/${deviceId}/policy`, "PUT", { requireApproval: false, privacy: { files: true, audio: true } })).status, 204);

  // Pairing: no code without a fresh proof.
  stale();
  await expectReverify(await api("/api/devices/codes", "POST", {}));
  fresh();
  const issued = await issueCode(base, origin, owner);
  assert.equal((await redeem(ws, issued.code, { name: "Laptop" })).op, "enrolled");

  // Invitation cancellation cannot bypass account deletion confirmation.
  stale();
  assert.equal((await api(`/api/invitations/${grantId}`, "DELETE")).status, 409);
});

test("signing out the owner's other browsers needs a fresh verification, a member's doesn't (I2)", async () => {
  const other = createSession(load().revision, undefined, "", "Firefox on Linux");
  const list = async (cookie = owner) => await (await api("/api/browsers", "GET", undefined, cookie)).json() as { id: string; client: string; current: boolean }[];
  const target = (await list()).find(b => b.client === "Firefox on Linux")!;
  stale();
  await expectReverify(await api("/api/browsers/" + target.id, "DELETE"));
  assert.equal((await api("/api/dashboard", "GET", undefined, "__Host-remote_session=" + other)).status, 200, "still signed in");
  fresh();
  assert.equal((await api("/api/browsers/" + target.id, "DELETE")).status, 204);

  const deviceId = await pair("Shared");
  const memberEmail = "browsers";
  update(d => { (d.members ??= []).push({ id: memberEmail, username: memberEmail, name: memberEmail, createdAt: new Date().toISOString() }); d.grants.push({ id: "m1", userId: memberEmail, deviceId, access: "view", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true }); });
  const member = "__Host-remote_session=" + memberSession(memberEmail);
  memberSession(memberEmail);
  stale();
  const theirs = (await list(member)).find(b => !b.current)!;
  assert.equal((await api("/api/browsers/" + theirs.id, "DELETE", undefined, member)).status, 204, "members sign in by username and can't re-verify");
});

test("following a less stable update channel needs a fresh verification; a more stable one doesn't (I-1)", async () => {
  // An explicit start, so the test doesn't depend on the channel the local build was stamped with.
  update(d => { d.updateChannel = "stable"; });
  try {
    const channel = async (value: string) => api("/api/update/channel", "PUT", { channel: value });
    stale();
    await expectReverify(await channel("dev"));
    assert.equal(load().updateChannel, "stable", "nothing changed");
    fresh();
    assert.equal((await channel("dev")).status, 200);
    assert.equal(load().updateChannel, "dev");
    stale();
    assert.equal((await channel("stable")).status, 200, "a more stable channel is free");
    assert.equal((await channel("stable")).status, 200, "unchanged is not widening");
    assert.equal(load().updateChannel, "stable");
    await expectReverify(await channel("dev"));
    for (const legacy of ["beta", "experimental"]) {
      const data = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...data, updateChannel: legacy }));
      assert.equal(load().updateChannel, "dev", "legacy preferences load as Dev");
      assert.equal((await channel("dev")).status, 200, "keeping Dev is not widening");
      assert.equal(JSON.parse(readFileSync(file, "utf8")).updateChannel, "dev");
    }
  } finally {
    update(d => { delete d.updateChannel; });
  }
});

test("legacy grants cannot give Users elevated keys (L8)", () => {
  const deviceId = load().devices[0]!.id;
  // A file from before the change: no marker, one grant relying on the old default and one that turned it off.
  const raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.elevatedOptIn;
  raw.grants = [
    { id: "old-default", userId: "old", deviceId, access: "full", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true },
    { id: "old-off", userId: "off", deviceId, access: "full", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true, permissions: { elevated: false, files: true } },
  ];
  raw.members = [...(raw.members ?? []), ...["old", "off"].map(u => ({ id: u, username: u, name: u, createdAt: "2026-01-01T00:00:00Z" }))];
  writeFileSync(file, JSON.stringify(raw));
  const migrated = load();
  assert.equal(grantPermissions(migrated.grants.find(g => g.id === "old-default")!).elevated, false, "legacy User grants are restricted");
  assert.deepEqual((migrated.grants.find(g => g.id === "old-off") as { permissions?: object }).permissions, { elevated: false, files: true });
  // The first write keeps the migration and the marker, so it runs once.
  update(d => { (d.members ??= []).push({ id: "new", username: "new", name: "new", createdAt: new Date().toISOString() }); d.grants.push({ id: "new", userId: "new", deviceId, access: "full", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true }); });
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.elevatedOptIn, true);
  assert.deepEqual(saved.grants.find((g: { id: string }) => g.id === "old-default").permissions, { elevated: false });
  assert.equal(grantPermissions(load().grants.find(g => g.id === "new")!).elevated, false, "new grants start without elevated keys");
  const newcomer = memberSession("new");
  const existing = memberSession("old");
  assert.equal(capabilities(load(), newcomer, deviceId, "full").elevated, false);
  assert.equal(capabilities(load(), existing, deviceId, "full").elevated, false);
});

// How a dashboard from before elevated keys were opt-in reads a grant (missing = on), and how this one does.
const oldReader = (g: { permissions?: { elevated?: unknown } }) => g.permissions?.elevated !== false;
const newReader = (g: { permissions?: { elevated?: unknown } }) => g.permissions?.elevated === true;

test("new grants save elevated: false, so an older dashboard on the same file agrees (A-1)", async () => {
  const deviceId = load().devices[0]!.id;
  fresh();
  const res = await api("/api/invitations", "POST", { deviceIds: [deviceId], access: "user", delivery: "copy" });
  assert.equal(res.status, 201);
  const saved = JSON.parse(readFileSync(file, "utf8")).grants.at(-1);
  assert.deepEqual(saved.permissions, { clipboard: false, files: false, elevated: false, terminal: false }, "explicit, not missing");
  assert.equal(oldReader(saved), false, "the previous reading");
  assert.equal(newReader(saved), false, "this reading");
  assert.equal(grantPermissions(saved).elevated, false);
});

test("a marked file's grants without a value are written as elevated: false; User grants are restricted (A-1)", () => {
  const deviceId = load().devices[0]!.id;
  const raw = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(raw.elevatedOptIn, true);
  const grant = (id: string, permissions?: object) => ({ id, username: id + "@example.test", deviceId, access: "full", expiresAt: null, inviteUntil: Date.now() + 60_000, accepted: true, ...(permissions ? { permissions } : {}) });
  raw.grants = [grant("missing"), grant("files", { files: true }), grant("on", { elevated: true }), grant("off", { elevated: false })];
  writeFileSync(file, JSON.stringify(raw));
  assert.equal(oldReader(raw.grants[0]), true, "the gap A-1 closes: the previous dashboard would read this as on");
  update(() => {});
  const byId = Object.fromEntries(JSON.parse(readFileSync(file, "utf8")).grants.map((g: { id: string }) => [g.id, g]));
  assert.deepEqual(byId.missing.permissions, { elevated: false });
  assert.deepEqual(byId.files.permissions, { files: true, elevated: false });
  assert.deepEqual(byId.on.permissions, { elevated: false }, "legacy User elevation removed");
  assert.deepEqual(byId.off.permissions, { elevated: false });
  for (const id of ["missing", "files", "on", "off"]) assert.equal(oldReader(byId[id]), newReader(byId[id]), `both readings agree on ${id}`);
});

test("the return path after single sign-on stays on this origin (L1)", () => {
  const hostile = [
    "/\t/evil.example/x", "/\n/evil.example", "/\r/evil.example", "/ /evil.example", "/\\evil.example", "/\\\\evil.example", "//evil.example",
    "/.//evil.example", "/x/..//evil.example", "https://evil.example", "http:evil.example", "\t//evil.example", "/\u0000/evil.example",
    "/sign-in", "/sign-in?next=/devices", "", 42, null,
  ];
  for (const value of hostile) {
    const next = safeNext(value);
    assert.equal(next, "/devices", `refused: ${JSON.stringify(value)}`);
  }
  // Encoded forms are not decoded into separators: they stay a path here.
  for (const value of ["/%09/evil.example", "/%2F%2Fevil.example", "/%5Cevil.example", "/devices/%2e%2e//evil.example"]) {
    const next = safeNext(value);
    assert.equal(new URL(next, origin).origin, origin, `stays on the origin: ${value} -> ${next}`);
    assert.ok(!next.startsWith("//"));
  }
  assert.equal(safeNext("/devices/abc/terminal?view=1#top"), "/devices/abc/terminal?view=1#top");
  assert.equal(safeNext("/devices/./abc"), "/devices/abc");
});

test("pairing limits count an IPv6 /64 as one client and cap a /48 (L5)", { timeout: 20000 }, async () => {
  later();
  const open: WebSocket[] = [];
  try {
    // Five at once per client, whichever addresses of its /64 it uses.
    for (let i = 1; i <= 5; i++) open.push((await enroll(`2001:db8:1:1::${i}`)).socket);
    await refusedUpgrade("2001:db8:1:1:ffff::9");
    // Another /64 of the same /48 is another client, up to twenty in the /48.
    for (const net of [2, 3, 4]) for (let i = 1; i <= 5; i++) open.push((await enroll(`2001:db8:1:${net}::${i}`)).socket);
    await refusedUpgrade("2001:db8:1:5::1");
    // Other networks are unaffected.
    open.push((await enroll("2001:db8:2:1::1")).socket);
    open.push((await enroll("198.51.100.7")).socket);
  } finally {
    for (const socket of open) socket.terminate();
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  // A place is given back when its socket closes.
  const again = await enroll("2001:db8:1:1::1");
  again.socket.terminate();
});

test("a computer that never says hello is closed after five seconds (L5)", { timeout: 10000 }, async () => {
  const socket = new WebSocket(ws + "/api/enroll", { headers: { "x-forwarded-for": "198.51.100.50" } });
  await once(socket, "open");
  const started = realNow();
  await once(socket, "close", { signal: AbortSignal.timeout(8000) });
  const took = realNow() - started;
  assert.ok(took >= 4000 && took < 7000, `closed after ${took} ms`);
});

test("the enrollment holds a limited number of places in all, and gives them back (I-6)", { timeout: 15000 }, async () => {
  later();
  const { enrollLimits } = await import("./pairing.ts");
  const saved = { ...enrollLimits };
  const open: WebSocket[] = [];
  Object.assign(enrollLimits, { total: 4 });
  try {
    for (const from of ["198.51.100.31", "198.51.100.32", "2001:db8:f:1::1", "2001:db8:f:2::1"]) open.push((await enroll(from)).socket);
    await refusedUpgrade("198.51.100.33");
  } finally {
    for (const socket of open) socket.terminate();
    Object.assign(enrollLimits, saved);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  (await enroll("198.51.100.33")).socket.terminate();
});

test("one account's wrong passwords and prompts never use up another's limit, and are recorded under its own name", async () => {
  later();
  update(d => { (d.members ??= []).push({ id: "limits-member", username: "limits", name: "Limits", role: "User", createdAt: new Date().toISOString() } as never); });
  const member = "__Host-remote_session=" + memberSession("limits-member");
  const verify = (cookie: string, wrong: string) => api("/api/auth/reverify/password", "POST", { password: wrong }, cookie);
  for (let i = 0; i < 10; i++) assert.equal((await verify(member, "wrong guess")).status, 401);
  assert.equal((await verify(member, "wrong guess")).status, 429);
  assert.equal((await verify(owner, password)).status, 204, "the Owner still confirms");
  assert.equal((await api("/api/auth/login/password", "POST", { username, password }, "")).status, 200, "and signs in");
  for (let i = 0; i < 11; i++) await api("/api/auth/reverify/options", "POST", {}, member);
  assert.notEqual((await api("/api/auth/reverify/options", "POST", {}, owner)).status, 429);
  const events = ((await (await api("/api/dashboard")).json()) as { events: { text: string; user?: string }[] }).events;
  const refused = events.filter(e => e.text === "Password re-verification failed");
  assert.ok(refused.length && refused.every(e => JSON.stringify(e).includes("limits")), JSON.stringify(refused[0]));
});

test("only the Owner can use the Owner's password form, and wrong guesses there are limited", async () => {
  later();
  update(d => { d.members!.find(m => m.id === "limits-member")!.role = "Admin"; });
  const admin = "__Host-remote_session=" + memberSession("limits-member");
  const change = (cookie: string, current: string) => api("/api/password", "PUT", { current, next: "another good password" }, cookie);
  const hash = load().password!.hash;
  assert.equal((await change(admin, password)).status, 403, "even with the right password");
  assert.equal((await change(admin, "wrong guess")).status, 403, "the same answer for a wrong one");
  fresh();
  for (let i = 0; i < 10; i++) assert.equal((await change(owner, "wrong guess")).status, 401);
  assert.equal((await change(owner, password)).status, 429);
  assert.equal(load().password!.hash, hash);
  later();
});

test("wrong passwords for names nobody has are limited like real ones, with a ceiling for all of them", async () => {
  later();
  const { signInLimit } = await import("./reverify.ts");
  const tries = (name: string) => api("/api/auth/login/password", "POST", { username: name, password: "wrong guess" }, "");
  for (const name of ["nobody", "limits"]) {
    for (let i = 0; i < 10; i++) assert.equal((await tries(name)).status, 401);
    assert.equal((await tries(name)).status, 429);
  }
  const before = signInLimit.failures;
  try {
    signInLimit.failures = 21;
    assert.equal((await tries("someone")).status, 401);
    assert.equal((await tries("someone-else")).status, 429);
  } finally { signInLimit.failures = before; later(); }
});

test("the sign-in prompt for an unknown name looks like a real one", async () => {
  const prompt = async (name: string, method = "passkey") =>
    ((await (await api("/api/auth/login/options", "POST", { username: name, method }, "")).json()) as { allowCredentials: { id: string; transports?: string[] }[] }).allowCredentials;
  const [a, again, b, key] = [await prompt("nobody"), await prompt("Nobody"), await prompt("someone"), await prompt("nobody", "key")];
  assert.deepEqual(a, again, "the same every time");
  assert.equal(new Set([a[0]!.id, b[0]!.id, key[0]!.id]).size, 3, "different for each name and method");
  for (const list of [a, b, key]) assert.ok(list.length === 1 && list[0]!.transports?.length);
});

test("a close reason with a long name fits the protocol's limit", async () => {
  const { closeReason } = await import("./http.ts");
  const words = closeReason("\u{1F600}".repeat(80) + " left the session");
  assert.ok(Buffer.byteLength(words) <= 123);
  assert.ok(!words.includes("\uFFFD"));
  assert.equal(closeReason("Host offline"), "Host offline");
});
