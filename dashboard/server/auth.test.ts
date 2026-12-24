import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(join(tmpdir(), "remote-auth-"));
const authFile = join(directory, "auth.json");
process.env.REMOTE_AUTH_FILE = authFile;
process.env.REMOTE_ORIGIN = "http://localhost:5173";
const { createApp } = await import("./app.ts");
const { load, createSession, changeCredentials } = await import("./store.ts");
const { newSecret } = await import("./totp.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const localFetch = globalThis.fetch;
const username = "owner";
const password = "temporary test password";
let session: string;

after(() => {
  server.close();
  rmSync(directory, { recursive: true, force: true });
});

function request(path: string, method = "GET", body?: object, cookie = session) {
  return localFetch(base + path, {
    method,
    redirect: "manual",
    headers: { origin: "http://localhost:5173", cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function firstCookie(response: Response) {
  return response.headers.getSetCookie()[0]!.split(";")[0]!;
}

beforeEach(async () => {
  rmSync(authFile, { force: true });
  const setup = await request("/api/auth/setup/password", "POST", { name: "Owner", username, password }, "");
  assert.equal(setup.status, 200);
  session = firstCookie(setup);
});

test("a competing writer cannot overwrite account data during recovery", () => {
  const before = load();
  const lock = authFile + ".lock";
  writeFileSync(lock, "");
  try {
    assert.throws(() => createSession(before.revision), /Account data is busy/);
    assert.deepEqual(load(), before);
  } finally {
    rmSync(lock);
  }
});

test("a write lock left by a crash is cleared, and one that may be alive never is", () => {
  const lock = authFile + ".lock";
  const { revision } = load();
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  // A lock from before the computer started is left behind, and a CI runner started only minutes ago.
  const minutesAgo = (n: number) => { const at = new Date(Date.now() - n * 60_000); utimesSync(lock, at, at); };
  const holder = (pid: number, host = hostname()) => writeFileSync(lock, JSON.stringify({ pid, host }));
  const cleared = (what: string) => {
    assert.doesNotThrow(() => createSession(revision), what);
    assert.ok(!existsSync(lock), `${what}: released`);
    assert.deepEqual(readdirSync(directory).filter(f => f.includes(".lock")), [], `${what}: nothing left`);
  };
  const kept = (what: string) => {
    const before = readFileSync(lock, "utf8");
    assert.throws(() => createSession(revision), /Account data is busy/, what);
    assert.equal(readFileSync(lock, "utf8"), before, what);
  };
  try {
    holder(dead); cleared("a process that ended");
    holder(process.pid); cleared("this process, which isn't writing");
    writeFileSync(lock, ""); minutesAgo(11); cleared("an old lock without a name");
    holder(process.ppid); kept("a running process, such as the command line");
    holder(process.ppid); minutesAgo(Math.min(5, uptime() / 120)); kept("a running process that is slow");
    holder(dead, "another-computer"); minutesAgo(60); kept("another computer's");
    writeFileSync(lock, "{"); kept("one being written");
    // The name a process claims before it clears this lock, and what it leaves when it stops right there.
    holder(dead);
    const claim = `${lock}.${createHash("sha256").update(statSync(lock).mtimeMs + readFileSync(lock, "utf8")).digest("hex").slice(0, 12)}`;
    writeFileSync(claim, JSON.stringify({ pid: process.ppid, host: hostname() })); kept("while another process is clearing it");
    writeFileSync(claim, JSON.stringify({ pid: dead, host: hostname() })); cleared("two crashes in a row");
  } finally {
    for (const f of readdirSync(directory)) if (f.includes(".lock")) rmSync(join(directory, f));
  }
});

test("password changes invalidate pending codes and other sessions", async () => {
  const other = await request("/api/auth/login/password", "POST", { username, password });
  assert.equal(other.status, 200);
  changeCredentials(load().revision, (data) => {
    data.totp = { secret: newSecret(), lastStep: -1, enabledAt: new Date().toISOString() };
  });
  const pending = await request("/api/auth/login/password", "POST", { username, password });
  assert.deepEqual(await pending.json(), { needsCode: true });
  const previous = load().revision;
  const change = await request("/api/password", "PUT", { current: password, next: password + " changed" });
  assert.equal(change.status, 200);
  assert.equal((await request("/api/auth/settings")).status, 200);
  assert.equal((await request("/api/auth/settings", "GET", undefined, firstCookie(other))).status, 401);
  assert.equal((await request("/api/auth/login/code", "POST", { code: "000000" }, firstCookie(pending))).status, 409);
  assert.throws(() => createSession(previous), /Account settings changed/);
});

test("recovery invalidates outstanding ceremonies and legacy accounts remain readable", async () => {
  const { revision, ...legacy } = load();
  assert.ok(revision);
  writeFileSync(authFile, JSON.stringify(legacy));
  assert.equal((await request("/api/auth/settings")).status, 200);
  const pending = await request("/api/totp/setup", "POST", {});
  assert.equal(pending.status, 200);
  const old = load().revision;
  execFileSync(process.execPath, [fileURLToPath(new URL("./reset.ts", import.meta.url)), "--yes"]);
  assert.throws(() => createSession(old), /Account settings changed/);
  const replacement = await request("/api/auth/setup/password", "POST", { name: "New owner", username, password });
  assert.equal(replacement.status, 200);
  const cookies = firstCookie(replacement) + "; " + firstCookie(pending);
  assert.equal((await request("/api/totp/verify", "POST", { code: "000000" }, cookies)).status, 409);
  assert.equal(load().totp, null);
});

test("sign-ins, refused attempts and sign-outs are logged with the address, after the session is saved", async () => {
  type Event = { user: string; tag: string; text: string; ip: string };
  const events = async () => ((await (await request("/api/dashboard")).json()) as { events: Event[] }).events;
  const tried = "someone";
  assert.equal((await request("/api/auth/login/password", "POST", { username: tried, password: "not it" }, "")).status, 401);
  assert.equal((await request("/api/auth/login/password", "POST", { username, password: "wrong " + password }, "")).status, 401);
  const lock = authFile + ".lock";
  writeFileSync(lock, "");
  try {
    assert.equal((await request("/api/auth/login/password", "POST", { username, password }, "")).status, 503);
  } finally {
    rmSync(lock);
  }
  const signIn = await request("/api/auth/login/password", "POST", { username, password }, "");
  assert.equal(signIn.status, 200);
  assert.equal((await request("/api/auth/logout", "POST", {}, firstCookie(signIn))).status, 204);
  const log = await events();
  const signIns = log.filter(e => e.text === "Owner signed in");
  // Setup and one successful password sign-in. The attempt that couldn't be saved isn't one.
  assert.equal(signIns.length, 2);
  const failed = log.filter(e => e.text === "Password sign-in failed");
  assert.deepEqual(failed.map(e => e.user).sort(), [username, tried].sort());
  assert.ok(log.some(e => e.text === "Signed out" && e.user === "Owner"));
  for (const e of [...signIns, ...failed]) assert.match(e.ip, /127\.0\.0\.1/);
  assert.ok(!JSON.stringify(log).includes(password), "no password reaches the log");
  assert.ok(log.every(e => e.tag === "Sign-in"));
});

// Last in the file: it fills the shared password limit for the rest of this process.
test("wrong passwords count towards the limit even when there is no owner yet", async (t) => {
  const later = Date.now() + 16 * 60_000; // past any failures earlier tests left
  t.mock.method(Date, "now", () => later);
  rmSync(authFile, { force: true });
  assert.equal(load().owner, null);
  for (let i = 0; i < 10; i++)
    assert.equal((await request("/api/auth/login/password", "POST", { username, password: "wrong" }, "")).status, 401);
  assert.equal((await request("/api/auth/login/password", "POST", { username, password: "wrong" }, "")).status, 429);
});
