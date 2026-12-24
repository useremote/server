// Password sign-in: a wrong password gets the same reply after the same work whether or not the username belongs to an
// account, so neither the answer nor its timing tells anyone which usernames exist. The work is compared step by step
// rather than by wall-clock time.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-invites-"));
const file = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: file });
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

// The steps a sign-in can take, in order, while `steps` is set: reading the account file, hashing, a
// constant-time comparison, any use of the activity journal, and the reply.
type Step = "load" | "hash" | "compare" | "journal" | "reply";
let steps: Step[] | undefined;
function watch<T extends object>(target: T, key: keyof T, step: Step, when: (...args: unknown[]) => boolean = () => true) {
  const original = target[key] as (...args: unknown[]) => unknown;
  (target as Record<keyof T, unknown>)[key] = function (this: unknown, ...args: unknown[]) {
    if (steps && when(...args)) steps.push(step);
    return original.apply(this, args);
  };
}
watch(fs, "statSync", "load", path => resolve(String(path)) === resolve(file));
watch(Object.getPrototypeOf(crypto.createHash("sha256")), "digest", "hash");
watch(crypto, "timingSafeEqual", "compare");
watch(DatabaseSync.prototype, "prepare", "journal");
watch(ServerResponse.prototype, "end", "reply");
// Named imports of node:fs and node:crypto in the server's modules follow the patched functions.
syncBuiltinESMExports();

const { createApp } = await import("./app.ts");
const { update } = await import("./store.ts");
const { hashPassword } = await import("./password.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const PASSWORD = "correct horse battery staple";
const invited = ["one", "two", "three"];
const hash = await hashPassword(PASSWORD);
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  for (const username of invited) {
    d.grants.push({ id: username, userId: username, deviceId: "desk", access: "view", expiresAt: null, inviteUntil: Date.now() + 86400_000, accepted: true });
    (d.members ??= []).push({ id: username, username, name: username, password: { hash, changedAt: new Date().toISOString() }, createdAt: new Date().toISOString() });
  }
});

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: object) =>
  fetch(base + path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

/** Signs in and lists the steps taken, through the work that runs once the reply is sent. */
async function signIn(username: string, password: string) {
  steps = [];
  try {
    const response = await post("/api/auth/login/password", { username, password });
    const body = await response.text();
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
    return { status: response.status, body, steps };
  } finally {
    steps = undefined;
  }
}

// A repeated step (the account file is read again when a timer happens to fire) is the same step.
const beforeReply = (taken: Step[]) => taken.slice(0, taken.indexOf("reply")).filter((step, i, all) => step !== all[i - 1]);

function refusals() {
  const db = new DatabaseSync(file + ".activity.sqlite", { readOnly: true });
  try {
    return db.prepare("SELECT user, ip FROM activity WHERE text='Password sign-in failed' ORDER BY rowid").all().map(row => ({ user: row.user, ip: row.ip }));
  } finally { db.close(); }
}

test("a wrong password does the same work before the reply for known and unknown usernames, and is recorded", async () => {
  const known = await signIn(invited[0]!, "not the password at all");
  const unknown = await signIn("nobody", "not the password at all");
  assert.deepEqual([known.status, known.body], [unknown.status, unknown.body], "the same reply");
  assert.equal(known.status, 401);
  assert.deepEqual(beforeReply(known.steps), beforeReply(unknown.steps), "the same steps before the reply");
  for (const step of ["load", "compare"] as const) assert.ok(beforeReply(unknown.steps).includes(step), `an unknown username still does "${step}"`);
  assert.deepEqual(refusals().map(r => r.user), [invited[0], "nobody"], "each refusal is recorded under the username tried");
});

test("a right password signs a member in, and an account that hasn't set one gets the same refusal as no account", async () => {
  const right = await signIn(invited[2]!, PASSWORD);
  assert.equal(right.status, 200);
  assert.ok(beforeReply(right.steps).includes("compare"));
  update(d => { d.members!.find(m => m.username === invited[1])!.password = undefined; });
  const none = await signIn(invited[1]!, PASSWORD);
  const unknown = await signIn("nobody", PASSWORD);
  assert.deepEqual([none.status, none.body], [unknown.status, unknown.body]);
});
