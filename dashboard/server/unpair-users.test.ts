// Unpairing a computer must not remove the people who had access to it: they stay listed, with no device, and a
// computer paired later is nobody's but its owner's until it is shared.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-unpair-users-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession } = await import("./store.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id: "desk", name: "desk", type: "laptop", ownerId: "owner", settings: {} });
  const grant = (username: string, deviceId: string) => ({
    id: username + deviceId, userId: username, deviceId, access: "user" as const, expiresAt: null, inviteUntil: 0, accepted: true,
    permissions: { elevated: false },
  });
  d.grants.push(grant("everything", "desk"), grant("some", "desk"));
  d.members = [
    { id: "everything", username: "everything", name: "Everything", createdAt: "2026-01-01T00:00:00Z" },
    { id: "some", username: "some", name: "Some", createdAt: "2026-01-01T00:00:00Z" },
  ];
});
const owner = "__Host-remote_session=" + createSession(load().revision);

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, method = "GET", body?: object) {
  if (method !== "GET") update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  return fetch(base + path, { method, headers: { origin, cookie: owner, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

type Person = { username: string; name: string; grants: { id: string; deviceId: string; device?: string }[] };
const people = async () => ((await (await api("/api/dashboard")).json()) as { users: Person[] }).users.filter(u => u.username && u.username !== "owner");

test("unpairing the only device keeps both people", async () => {
  assert.equal((await api("/api/devices/desk", "DELETE")).status, 204);
  assert.deepEqual(load().devices, []);
  const list = await people();
  assert.deepEqual(list.map(u => u.username).sort(), ["everything", "some"]);
  for (const u of list) assert.deepEqual(u.grants, []);
  assert.ok(load().members?.some(m => m.username === "some"), "the account stays");
  assert.deepEqual(load().grants, [], "and nothing points at a device that is gone");
});

/** Pairs a computer the way the owner does, with a code from Add device, and returns its id. */
async function pair(name: string) {
  update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  return (await pairDevice(base, origin, owner, name)).deviceId;
}

test("a computer paired later is shared with nobody", async () => {
  const den = await pair("den");
  assert.ok(!load().grants.some(g => g.deviceId === den));
  for (const u of await people()) assert.deepEqual(u.grants, []);
});

test("one of two devices going leaves the person's other access alone", async () => {
  const lab = await pair("lab");
  const den = load().devices.find(d => d.name === "den")!.id;
  for (const id of [lab, den]) assert.equal((await api(`/api/devices/${id}/people/everything`, "PUT", { access: "user" })).status, 204);
  assert.equal((await api("/api/devices/" + den, "DELETE")).status, 204);
  assert.deepEqual(load().grants.filter(g => g.userId === "everything").map(g => g.deviceId), [lab]);
});
