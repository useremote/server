// Session history: only the owner deletes ended sessions or clears them, running sessions stay, each deletion is
// recorded as a security event that survives clearing, and the mode a stream ran with is listed.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-history-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });
const { createApp } = await import("./app.ts");
const { load, update, createSession, memberSession, hashToken } = await import("./store.ts");
const { beginStream, finishStream, records } = await import("./activity.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;

update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id: "desk", name: "Desk", type: "desktop", credentialHash: "", ownerId: "owner", settings: {} } as never);
  d.grants.push({ id: "grant", deviceId: "desk", userId: "member", access: "view", accepted: true, expiresAt: null, inviteUntil: 0 } as never);
  (d.members ??= []).push({ id: "member", username: "member", name: "member", createdAt: new Date().toISOString() });
});
const owner = "__Host-remote_session=" + createSession(load().revision);
const member = "__Host-remote_session=" + memberSession("member");

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, method = "GET", body?: object, cookie = owner, from = origin) {
  return fetch(base + path, { method, headers: { origin: from, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

let n = 0;
function stream(access?: "full" | "user" | "view", ended = true, userId = "owner") {
  const id = (++n).toString(16).padStart(32, "0");
  beginStream("owner", id, userId, userId === "owner" ? "Owner" : "member", "Desk", Date.now() - 60_000, "Edge on Windows", access);
  if (ended) finishStream(id, "Viewer disconnected");
  return id;
}

const historyIds = () => records("owner").history.map(h => h.id);
const historyEvents = () => records("owner").events.filter(e => e.tag === "History");

test("ended sessions list the mode they ran with, and older or invalid modes are left blank", async () => {
  const full = stream("full"), view = stream("view"), none = stream(undefined), bad = stream("admin" as never);
  const listed = new Map(records("owner").history.map(h => [h.id, h.access]));
  assert.deepEqual([full, view, none, bad].map(id => listed.get(id)), ["full", "view", "", ""]);
  const body = await (await api("/api/dashboard")).json() as { history: { id: string; access: string }[]; events: { kind: string; tag: string }[] };
  assert.equal(body.history.find(h => h.id === view)?.access, "view");
  assert.ok(body.events.every(e => e.kind === (["Sign-in", "Pairing", "Invite", "User", "History"].includes(e.tag) ? "security" : "activity")));
  assert.ok(body.events.some(e => e.kind === "security"), "the owner's sign-in is a security event");
});

test("members cannot delete or clear history, and their own list still shows only what they did", async () => {
  const mine = stream("view", true, "member");
  const ownerOnly = stream("full");
  assert.equal((await api("/api/history/sessions/" + ownerOnly, "DELETE", undefined, member)).status, 404, "members never reach the route");
  assert.equal((await api("/api/history/sessions", "DELETE", { confirm: "clear" }, member)).status, 404);
  assert.equal((await api("/api/history/sessions/" + mine, "DELETE", undefined, "")).status, 401);
  assert.ok(historyIds().includes(ownerOnly) && historyIds().includes(mine));
  const body = await (await api("/api/dashboard", "GET", undefined, member)).json() as { history: { id: string; access: string }[]; events: { user: string; text: string }[] };
  assert.deepEqual(body.history.map(h => [h.id, h.access]), [[mine, "view"]]);
  assert.deepEqual(body.events.map(e => [e.user, e.text]), [["member", "Member signed in"]], "their own sign-in, and nothing of the owner's");
});

test("the owner deletes one ended session, and the deletion is recorded with who and where", async () => {
  const id = stream("user");
  const before = historyEvents().length;
  assert.equal((await api("/api/history/sessions/" + id, "DELETE", undefined, owner, "https://evil.example")).status, 403, "cross-origin is refused");
  assert.equal((await api("/api/history/sessions/" + id, "DELETE")).status, 204);
  assert.ok(!historyIds().includes(id));
  const events = historyEvents();
  assert.equal(events.length, before + 1);
  assert.deepEqual([events[0]!.user, events[0]!.text, events[0]!.target, events[0]!.kind], ["Owner", "Session record deleted", "Desk", "security"]);
  assert.ok(String(events[0]!.ip));
  assert.equal((await api("/api/history/sessions/" + id, "DELETE")).status, 404, "a second delete finds nothing and records nothing");
  assert.equal(historyEvents().length, before + 1);
  assert.equal((await api("/api/history/sessions/" + "x".repeat(65), "DELETE")).status, 404);
});

test("a running session is never deleted or cleared", async () => {
  const running = stream("full", false);
  assert.equal((await api("/api/history/sessions/" + running, "DELETE")).status, 404);
  assert.equal((await api("/api/history/sessions", "DELETE", { confirm: "clear" })).status, 200);
  finishStream(running, "Viewer disconnected");
  assert.deepEqual(historyIds(), [running], "it is listed once it ends");
});

test("clearing needs confirmation, keeps every event, and records how many sessions it removed", async () => {
  stream("full");
  stream("view");
  const kept = historyIds().length;
  assert.equal((await api("/api/history/sessions", "DELETE", {})).status, 400);
  assert.equal((await api("/api/history/sessions", "DELETE", { confirm: "yes" })).status, 400);
  assert.equal(historyIds().length, kept);
  const eventsBefore = records("owner").events.map(e => e.id);
  const response = await api("/api/history/sessions", "DELETE", { confirm: "clear" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: kept });
  assert.deepEqual(historyIds(), []);
  const after = records("owner").events;
  assert.ok(eventsBefore.every(id => after.some(e => e.id === id)), "no event is removed");
  assert.deepEqual([after[0]!.text, after[0]!.target], ["Session history cleared", `${kept} sessions`]);
  const count = historyEvents().length;
  assert.equal((await api("/api/history/sessions", "DELETE", { confirm: "clear" })).status, 200, "clearing an empty history succeeds");
  assert.equal(historyEvents().length, count, "and records nothing");
});

test("clearing history needs a recent confirmation, and the grace period setting decides how recent", async () => {
  const stale = "__Host-remote_session=" + createSession(load().revision, undefined, "", "", null);
  stream("full");
  for (const [path, body] of [["/api/history/sessions", { confirm: "clear" }], ["/api/history/activity", { confirm: "clear" }]] as const) {
    const res = await api(path, "DELETE", body, stale);
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { reverify?: boolean }).reverify, true);
  }
  // A confirmation 3 minutes ago is fresh under the 5 minute default, stale under "1 minute" and "every time".
  const at = Date.now() - 3 * 60_000;
  update(d => { d.sessions[hashToken(stale.split("=")[1]!)]!.verifiedAt = at; });
  const seen = async (minutes?: number) => {
    update(d => { d.server = minutes === undefined ? {} : { reverify_minutes: minutes }; });
    return (await api("/api/history/activity", "DELETE", { confirm: "nope" }, stale)).status;
  };
  assert.equal(await seen(), 400, "default is 5 minutes");
  assert.equal(await seen(15), 400);
  assert.equal(await seen(1), 403);
  assert.equal(await seen(0), 403);
  update(d => { d.server = {}; });
});

test("only the owner changes the grace period, and a longer one needs a fresh confirmation", async () => {
  const stale = "__Host-remote_session=" + createSession(load().revision, undefined, "", "", null);
  assert.equal((await api("/api/settings", "PUT", { reverify_minutes: 15 }, stale)).status, 403);
  assert.equal((await api("/api/settings", "PUT", { reverify_minutes: 7 })).status, 400, "only listed values");
  assert.equal((await api("/api/settings", "PUT", { reverify_minutes: 1 }, stale)).status, 204, "a shorter one is always allowed");
  assert.equal(load().server.reverify_minutes, 1);
  assert.equal((await api("/api/settings", "PUT", { reverify_minutes: 5 })).status, 204);
  update(d => { d.server = {}; });
});

test("clearing activity deletes only activity events, keeps security and failed sign-ins, and records who did it", async () => {
  const { activity, failedSignIn } = await import("./activity.ts");
  activity("owner", "Owner", "Session", "Session started", "Desk", "desk");
  activity("owner", "Owner", "Device", "Device updated", "Desk", "desk");
  activity("owner", "Owner", "User", "Changed session access to full", "Desk", "desk");
  activity("owner", "Owner", "Settings", "Changed a setting", "", "");
  failedSignIn("owner", "someone", "Password sign-in failed", "203.0.113.5");
  const tags = () => records("owner").events.map(e => e.tag);
  assert.ok(tags().includes("Session") && tags().includes("Device"));
  const member = await api("/api/history/activity", "DELETE", { confirm: "clear" }, "__Host-remote_session=" + memberSession("member"));
  assert.equal(member.status, 404, "members never reach the route");
  assert.equal((await api("/api/history/activity", "DELETE", {})).status, 400);
  const res = await api("/api/history/activity", "DELETE", { confirm: "clear" });
  assert.equal(res.status, 200);
  assert.ok(((await res.json()) as { deleted: number }).deleted >= 2);
  const left = records("owner").events;
  assert.ok(left.every(e => e.kind === "security" || e.text === "Password sign-in failed"), "no activity events remain");
  for (const text of ["Changed session access to full", "Changed a setting", "Password sign-in failed"]) assert.ok(left.some(e => e.text === text), text + " is kept");
  assert.ok(left.some(e => e.tag === "History" && e.text === "Activity cleared" && e.user === "Owner"), "the clearing is recorded");
});
