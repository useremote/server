// Restart, sleep and shut down through a mock host socket. Nothing here talks to a real host app, and no
// computer is ever restarted, suspended or shut down.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const dir = mkdtempSync(join(tmpdir(), "remote-power-"));
const authFile = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: authFile, REMOTE_TEST_HEARTBEAT_MS: "100000",
  REMOTE_TEST_POWER_ANSWER_MS: "1500" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const owner = "__Host-remote_session=" + createSession(load().revision);
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** These tests move the clock: keep the owner's sign-in recently verified, as the dashboard's "Confirm it's you" would. */
const fresh = () => update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });

function api(path: string, method = "GET", body?: object, cookie = owner, from = origin) {
  if (method !== "GET") fresh();
  return fetch(base + path, { method, headers: { origin: from, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

/** The host's next text message, or undefined if none arrives in time. */
async function next(socket: WebSocket, ms = 4000): Promise<Record<string, unknown> | undefined> {
  try {
    const [payload] = await once(socket, "message", { signal: AbortSignal.timeout(ms) });
    return JSON.parse(payload.toString());
  } catch {
    return undefined;
  }
}

async function pair(name: string) {
  update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  const { deviceId, credential } = await pairDevice(base, origin, owner, name);
  return { id: deviceId, credential };
}

/** A mock host app: it proves its credential, then reports the power actions it offers. */
async function connect(id: string, credential: string, power?: string[]) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": id } });
  assert.equal((await next(host))?.op, "paired");
  report(host, power);
  await new Promise(resolve => setTimeout(resolve, 50));
  return host;
}

function report(host: WebSocket, power?: string[]) {
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], ...(power ? { power } : {}) }));
}

const intent = async (id: string, action: string, cookie = owner) => {
  const res = await api(`/api/devices/${id}/power/intents`, "POST", { action }, cookie);
  return { status: res.status, body: await res.json() as { intent?: string; error?: string } };
};
type Availability = { available: boolean; reason?: string };
type PowerState = { actions: Record<string, Availability> };
const power = async (id: string) => await (await api(`/api/devices/${id}/power`)).json() as PowerState;
const confirm = (id: string, body: object, cookie = owner) => api(`/api/devices/${id}/power`, "POST", { confirm: true, ...body }, cookie);

async function events() {
  const data = await (await api("/api/dashboard")).json() as { events: { text: string }[] };
  return data.events.map(e => e.text);
}

test("only actions the computer offers are available, and Wake is not a power action", async () => {
  const { id, credential } = await pair("Offline");
  let state = await power(id);
  assert.deepEqual(state.actions.restart, { available: false, reason: "The computer is offline." });
  assert.equal("wake" in state, false, "wake has its own route");

  const host = await connect(id, credential, ["restart", "shutdown", "restart", "sleep"]);
  state = await power(id);
  assert.equal(state.actions.restart.available, false, "a malformed list offers nothing");
  report(host, ["restart", "shutdown", "sleep "]);
  await new Promise(resolve => setTimeout(resolve, 50));
  state = await power(id);
  assert.deepEqual(state.actions.restart, { available: true });
  assert.deepEqual(state.actions.shutdown, { available: true });
  assert.equal(state.actions.sleep.available, false, "only exact names count");
  assert.equal((await intent(id, "sleep")).status, 409);
  assert.equal((await intent(id, "hibernate")).status, 400);
  assert.equal((await intent(id, "wake")).status, 400);
  assert.equal((await confirm(id, { action: "wake" })).status, 400);
  assert.equal((await intent(id, "shutdown /f")).status, 400);

  // A host that stops offering (its opt-in removed, or the lock on) withdraws the actions.
  report(host);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await intent(id, "restart")).status, 409);
  assert.equal(await next(host, 200), undefined, "nothing reached the host");
  host.close();
});

test("only a manager's same-origin session can ask", async () => {
  const { id, credential } = await pair("Guarded");
  const host = await connect(id, credential, ["restart"]);
  assert.equal((await api(`/api/devices/${id}/power`, "GET", undefined, "")).status, 401);
  assert.equal((await intent(id, "restart", "")).status, 401);
  assert.equal((await api(`/api/devices/${id}/power/intents`, "POST", { action: "restart" }, owner, "https://evil.example")).status, 403);
  // An invited User, whatever their access to this device, can't use the power routes.
  const member = memberSession("m-u", d => {
    (d.members ??= []).push({ id: "m-u", username: "m-u", name: "m-u", createdAt: new Date().toISOString() }); d.grants.push({ id: "g1", userId: "m-u", deviceId: id, access: "full", accepted: true, inviteUntil: 0, expiresAt: null });
  });
  const cookie = "__Host-remote_session=" + member;
  assert.equal((await api("/api/dashboard", "GET", undefined, cookie)).status, 200, "signed-in member");
  assert.equal((await api(`/api/devices/${id}/power`, "GET", undefined, cookie)).status, 403);
  assert.equal((await intent(id, "restart", cookie)).status, 403);
  const real = (await intent(id, "restart")).body.intent!;
  assert.equal((await confirm(id, { intent: real, action: "restart" }, cookie)).status, 403);
  assert.equal(await next(host, 200), undefined, "nothing reached the host");
  host.close();
});

test("a confirmation is single use, bound and expires, and the host answers each request", async () => {
  const { id, credential } = await pair("Lab");
  let host = await connect(id, credential, ["restart", "shutdown"]);

  assert.equal((await confirm(id, { action: "restart" })).status, 409, "no dialog confirmation");
  const first = (await intent(id, "restart")).body.intent!;
  assert.equal((await api(`/api/devices/${id}/power`, "POST", { intent: first, action: "restart" })).status, 400, "confirm must be explicit");
  assert.equal((await confirm(id, { intent: first, action: "restart" })).status, 409, "a refused attempt still uses it up");

  // Accepted: the host gets only the fixed fields, whatever else the page sends.
  const ok = (await intent(id, "restart")).body.intent!;
  const asked = next(host);
  const reply = confirm(id, { intent: ok, action: "restart", command: "format c:" });
  const request = (await asked)!;
  assert.deepEqual(Object.keys(request).sort(), ["action", "expiresAt", "id", "op", "ttlMs"]);
  assert.equal(request.op, "power");
  assert.equal(request.action, "restart");
  assert.match(String(request.id), /^[a-f0-9]{32}$/);
  assert.ok(Number(request.expiresAt) > Date.now() && Number(request.expiresAt) <= Date.now() + 10_000);
  host.send(JSON.stringify({ op: "power-result", id: "0".repeat(32), result: "accepted" }));
  host.send(JSON.stringify({ op: "power-result", id: request.id, result: "accepted" }));
  const accepted = await reply;
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { result: "accepted" });
  assert.equal((await confirm(id, { intent: ok, action: "restart" })).status, 409, "never replayed");
  assert.equal(await next(host, 200), undefined);

  // Bound to the action, the session and the host connection.
  const mismatch = (await intent(id, "restart")).body.intent!;
  assert.equal((await confirm(id, { intent: mismatch, action: "shutdown" })).status, 409);
  const other = "__Host-remote_session=" + createSession(load().revision);
  const mine = (await intent(id, "restart")).body.intent!;
  assert.equal((await confirm(id, { intent: mine, action: "restart" }, other)).status, 409);
  const stale = (await intent(id, "shutdown")).body.intent!;
  host.close();
  host = await connect(id, credential, ["restart", "shutdown"]);
  assert.equal((await confirm(id, { intent: stale, action: "shutdown" })).status, 409, "the computer reconnected");
  const late = (await intent(id, "shutdown")).body.intent!;
  offset += 121_000;
  assert.equal((await confirm(id, { intent: late, action: "shutdown" })).status, 409, "expired");
  assert.equal(await next(host, 200), undefined, "none of these reached the host");

  // Refused by the host, with its reason.
  const refusedIntent = (await intent(id, "shutdown")).body.intent!;
  const refusing = next(host);
  const refused = confirm(id, { intent: refusedIntent, action: "shutdown" });
  host.send(JSON.stringify({ op: "power-result", id: (await refusing)!.id, result: "refused", reason: "The emergency lock is on." }));
  const answer = await refused;
  assert.equal(answer.status, 409);
  assert.match((await answer.json() as { error: string }).error, /emergency lock/);

  // Silence times out.
  const silentIntent = (await intent(id, "restart")).body.intent!;
  const silent = await confirm(id, { intent: silentIntent, action: "restart" });
  assert.equal(silent.status, 504);
  await next(host, 100);

  // At most three requests per computer in ten minutes, then again after.
  const limited = (await intent(id, "restart")).body.intent!;
  assert.equal((await confirm(id, { intent: limited, action: "restart" })).status, 429);
  offset += 600_001;
  const again = (await intent(id, "restart")).body.intent!;
  const waiting = next(host);
  const allowed = confirm(id, { intent: again, action: "restart" });
  host.send(JSON.stringify({ op: "power-result", id: (await waiting)!.id, result: "accepted" }));
  assert.equal((await allowed).status, 200);

  const log = await events();
  for (const text of ["Restart requested", "Restart accepted by the computer", "Shut down refused by the computer: The emergency lock is on.",
    "Restart not answered by the computer", "Power request refused: confirmation expired or already used"])
    assert.ok(log.includes(text), `audited: ${text}`);
  host.close();
});

test("hosting turned off or a removed device refuses, and a disconnect ends the wait", async () => {
  const { id, credential } = await pair("Gone");
  const host = await connect(id, credential, ["restart"]);
  const pending = (await intent(id, "restart")).body.intent!;
  const concurrent = (await intent(id, "restart")).body.intent!;
  const asked = next(host);
  const reply = confirm(id, { intent: pending, action: "restart" });
  await asked;
  const blocked = await confirm(id, { intent: concurrent, action: "restart" });
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json() as { error: string }).error, /Another power request/);
  host.close();
  assert.equal((await reply).status, 502);
  assert.ok((await events()).includes("Restart not answered: the computer disconnected"));

  const again = await connect(id, credential, ["restart"]);
  update(d => { d.server.native_host_enabled = false; });
  assert.equal((await intent(id, "restart")).status, 409);
  update(d => { d.server.native_host_enabled = true; });
  const before = (await intent(id, "restart")).body.intent!;
  assert.equal((await api(`/api/devices/${id}`, "DELETE")).status, 204);
  assert.equal((await confirm(id, { intent: before, action: "restart" })).status, 403);
  again.close();
});

test("a request never reaches the host if its audit entry cannot be written", async () => {
  const { id, credential } = await pair("Audit");
  const host = await connect(id, credential, ["restart"]);
  const prepared = (await intent(id, "restart")).body.intent;
  assert.ok(prepared);
  const journal = authFile + ".activity.sqlite";
  const backup = journal + ".test-backup";
  const asked = next(host, 250);
  renameSync(journal, backup);
  mkdirSync(journal);
  try {
    const result = await confirm(id, { intent: prepared, action: "restart" });
    assert.equal(result.status, 503);
    assert.match((await result.json() as { error: string }).error, /activity log is unavailable/);
    assert.equal(await asked, undefined);
  } finally {
    rmSync(journal, { recursive: true });
    renameSync(backup, journal);
    host.close();
  }
});
