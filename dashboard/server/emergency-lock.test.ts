import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const dir = mkdtempSync(join(tmpdir(), "remote-emergency-lock-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });
const { createApp } = await import("./app.ts");
const { hashToken, update } = await import("./store.ts");
const { activity, clearActivity, records } = await import("./activity.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const url = `ws://127.0.0.1:${addr.port}/api/host/emergency-lock`;
const deviceId = "a".repeat(32);
const otherId = "b".repeat(32);
const credential = "x".repeat(43);
const headers = { authorization: "Bearer " + credential, "x-remote-device": deviceId };
const event = { op: "emergency-lock", id: "1".repeat(32), locked: true, at: Date.now() - 1000 };

update(d => {
  d.owner = { id: "owner", name: "Owner", username: "owner" };
  d.devices.push({ id: deviceId, name: "Office PC", type: "desktop", ownerId: "owner", settings: {}, credentialHash: hashToken(credential) },
    { id: otherId, name: "Other PC", type: "desktop", ownerId: "owner", settings: {}, credentialHash: hashToken("z".repeat(43)) });
});

after(async () => {
  server.emit("close");
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const signal = () => ({ signal: AbortSignal.timeout(3000) });

async function connect() {
  const socket = new WebSocket(url, { headers });
  await once(socket, "open", signal());
  return socket;
}

async function report(change: typeof event) {
  const socket = await connect();
  const reply = once(socket, "message", signal());
  const closed = once(socket, "close", signal());
  socket.send(JSON.stringify(change));
  assert.deepEqual(JSON.parse(String((await reply)[0])), { op: "emergency-lock-recorded", id: change.id });
  await closed;
}

test("only the paired host can record an emergency lock event for its device", async () => {
  for (const [requestHeaders, expected] of [[{}, 401], [{ ...headers, "x-remote-device": otherId }, 401],
    [{ ...headers, origin }, 403], [{ ...headers, cookie: "session=example" }, 403]] as const) {
    const socket = new WebSocket(url, { headers: requestHeaders });
    const [, response] = await once(socket, "unexpected-response", signal());
    assert.equal(response.statusCode, expected);
    response.resume();
  }
  for (const frame of [JSON.stringify({ ...event, locked: "yes" }), Buffer.from(JSON.stringify(event))]) {
    const socket = await connect();
    const closed = once(socket, "close", signal());
    socket.send(frame);
    assert.equal((await closed)[0], 4003);
  }
  assert.deepEqual(records("owner").events, []);
});

test("lock and unlock keep their original times and survive retries and clear activity", async () => {
  await report(event);
  await report(event);
  await report({ ...event, id: "2".repeat(32), locked: false, at: event.at + 1 });
  activity("owner", "Host app", "Device", "Ordinary activity");
  assert.equal(clearActivity("owner", { user: "Owner", ip: "127.0.0.1" }), 1);
  const events = records("owner").events.filter(entry => entry.tag === "Power");
  assert.deepEqual(events.map(({ text, kind, time, target, deviceId }) => ({ text, kind, time, target, deviceId })), [
    { text: "Emergency lock turned off", kind: "security", time: new Date(event.at + 1).toISOString(), target: "Office PC", deviceId },
    { text: "Emergency lock turned on", kind: "security", time: new Date(event.at).toISOString(), target: "Office PC", deviceId },
  ]);
});
