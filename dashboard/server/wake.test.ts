// Wake-on-LAN through mock host sockets. No computer is woken: relays here are test sockets, and the only packets
// sent go to a UDP socket on 127.0.0.1 that the test opens itself.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { broadcastAddress, magicPacket, normalizeMac, parseIpv4, sameSubnet, WAKE_MAX_MACS } from "@remote/shared/wake";

const dir = mkdtempSync(join(tmpdir(), "remote-wake-"));
const authFile = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: authFile, REMOTE_TEST_HEARTBEAT_MS: "100000",
  REMOTE_TEST_WAKE_ANSWER_MS: "300", REMOTE_TEST_WAKE_SETTLE_MS: "1200" });
delete process.env.REMOTE_WAKE_DIRECT;
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, memberSession } = await import("./store.ts");
const { sendMagicPackets, readWakeReport } = await import("./wake.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const owner = "__Host-remote_session=" + createSession(load().revision);

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, method = "GET", body?: object, cookie = owner, from = origin) {
  return fetch(base + path, { method, headers: { origin: from, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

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

type Wake = { relay?: boolean; adapters?: unknown[] | null; fastStartup?: boolean };
const settle = () => new Promise(resolve => setTimeout(resolve, 60));
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function report(host: WebSocket, wake?: Wake) {
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], ...(wake ? { wake } : {}) }));
}

/** A mock host app: it proves its credential, then reports its network details. */
async function connect(id: string, credential: string, wake?: Wake) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": id } });
  assert.equal((await next(host))?.op, "paired");
  report(host, wake);
  await settle();
  return host;
}

async function closed(host: WebSocket) {
  host.close();
  await once(host, "close");
  await settle();
}

const adapter = (mac: string, ipv4: string, prefix = 24, extra: object = {}) => ({ mac, media: "wired", ipv4, prefix, magic: "enabled", armed: true, ...extra });

type State = { available: boolean; reason?: string; online: boolean; relays: { id: string; name: string }[]; direct: boolean;
  info: { adapters: { mac: string; network: string; magic: string }[]; fastStartup: boolean | null } | null; warnings: string[] };
const state = async (id: string, cookie = owner) => await (await api(`/api/devices/${id}/wake`, "GET", undefined, cookie)).json() as State;
const wake = (id: string, cookie = owner, body: object = { confirm: true }) => api(`/api/devices/${id}/wake`, "POST", body, cookie);

async function events() {
  const data = await (await api("/api/dashboard")).json() as { events: { text: string }[] };
  return data.events.map(e => e.text);
}

/** Answers the next wake request on a mock relay, and returns it. */
async function answer(relay: WebSocket, reply: (id: string) => object | undefined) {
  const request = await next(relay);
  assert.equal(request?.op, "wake");
  const r = reply(request!.id as string);
  if (r) relay.send(JSON.stringify({ op: "wake-result", id: request!.id, ...r }));
  return request!;
}

test("shared helpers: MAC addresses, networks and the magic packet", () => {
  assert.equal(normalizeMac("AA-BB-CC-DD-EE-0F"), "aa:bb:cc:dd:ee:0f");
  assert.equal(normalizeMac("aabbccddee0f"), "aa:bb:cc:dd:ee:0f");
  for (const bad of ["", "aa:bb:cc:dd:ee", "aa:bb-cc:dd:ee:ff", "00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff", "01:00:5e:00:00:01", "gg:bb:cc:dd:ee:ff", 42, "aa:bb:cc:dd:ee:ff:00"])
    assert.equal(normalizeMac(bad), undefined, String(bad));
  assert.equal(parseIpv4("192.168.001.1"), undefined, "no leading zeros");
  assert.equal(broadcastAddress("192.168.1.20", 24), "192.168.1.255");
  assert.equal(broadcastAddress("10.0.5.9", 16), "10.0.255.255");
  assert.equal(broadcastAddress("172.16.4.1", 22), "172.16.7.255");
  for (const [ip, prefix] of [["127.0.0.1", 8], ["169.254.3.4", 16], ["224.0.0.1", 4], ["10.0.0.1", 31], ["10.0.0.1", 0], ["1.2.3", 24]] as const)
    assert.equal(broadcastAddress(ip, prefix), undefined, `${ip}/${prefix}`);
  assert.ok(sameSubnet({ ipv4: "192.168.1.2", prefix: 24 }, { ipv4: "192.168.1.250", prefix: 24 }));
  assert.ok(!sameSubnet({ ipv4: "192.168.1.2", prefix: 24 }, { ipv4: "192.168.2.2", prefix: 24 }));
  assert.ok(!sameSubnet({ ipv4: "192.168.1.2", prefix: 24 }, { ipv4: "192.168.1.3", prefix: 23 }), "different prefixes");
  const packet = magicPacket("01-23-45-67-89-ab".replace(/^01/, "02"));
  assert.equal(packet.length, 102);
  assert.deepEqual([...packet.subarray(0, 6)], [255, 255, 255, 255, 255, 255]);
  for (let i = 0; i < 16; i++) assert.deepEqual([...packet.subarray(6 + i * 6, 12 + i * 6)], [0x02, 0x23, 0x45, 0x67, 0x89, 0xab]);
  assert.throws(() => magicPacket("ff:ff:ff:ff:ff:ff"));
});

test("a host's report is checked, and the broadcast address is worked out by the dashboard", () => {
  assert.equal(readWakeReport(undefined), undefined);
  assert.deepEqual(readWakeReport({ relay: true, adapters: null }), { relay: true, adapters: null, fastStartup: null });
  const r = readWakeReport({ relay: "yes", fastStartup: true, adapters: [
    { ...adapter("AA:BB:CC:00:00:01", "192.168.1.5"), broadcast: "8.8.8.8" },
    adapter("aa:bb:cc:00:00:01", "192.168.1.6"), // duplicate
    adapter("ff:ff:ff:ff:ff:ff", "192.168.1.7"),
    adapter("aa:bb:cc:00:00:02", "127.0.0.1", 8),
    adapter("aa:bb:cc:00:00:03", "10.0.0.2", 32),
    { ...adapter("aa:bb:cc:00:00:04", "10.1.0.2", 16), media: "laser", magic: "maybe", armed: "no" },
  ] })!;
  assert.equal(r.relay, false, "only true opts in");
  assert.deepEqual(r.adapters, [
    { mac: "aa:bb:cc:00:00:01", ipv4: "192.168.1.5", prefix: 24, broadcast: "192.168.1.255", media: "wired", magic: "enabled", armed: true },
    { mac: "aa:bb:cc:00:00:04", ipv4: "10.1.0.2", prefix: 16, broadcast: "10.1.255.255", media: "other", magic: "unknown", armed: null },
  ]);
  assert.equal(readWakeReport({ adapters: new Array(9).fill(adapter("aa:bb:cc:00:00:01", "10.0.0.1")) })!.adapters, null, "too many: nothing to go on");
  assert.equal(readWakeReport({ adapters: "eth0" })!.adapters, null);
  assert.deepEqual(readWakeReport({ adapters: [] })!.adapters, [], "a finished list with nothing in it");
});

test("sends a real magic packet to a local UDP socket", async () => {
  const listener = createSocket("udp4");
  await new Promise<void>(resolve => listener.bind(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  const got: Buffer[] = [];
  listener.on("message", data => got.push(data));
  const sent = await sendMagicPackets(["02:11:22:33:44:55", "02:11:22:33:44:66"], [{ address: "127.0.0.1", port }]);
  assert.equal(sent, 2);
  for (let i = 0; i < 50 && got.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  listener.close();
  assert.equal(got.length, 2);
  assert.deepEqual(got[0], Buffer.from(magicPacket("02:11:22:33:44:55")));
  assert.deepEqual(got[1], Buffer.from(magicPacket("02:11:22:33:44:66")));
  assert.equal(got[0]!.toString("hex"), "ffffffffffff" + "021122334455".repeat(16));
});

test("network details and Wake are for the device's managers", async () => {
  const { id, credential } = await pair("Private");
  const host = await connect(id, credential, { adapters: [adapter("02:aa:00:00:00:01", "192.168.7.20")], fastStartup: true });
  assert.equal(load().devices.find(d => d.id === id)?.wake?.adapters[0]?.mac, "02:aa:00:00:00:01", "kept with the device");
  await closed(host);

  const member = memberSession("m-u", d => {
    (d.members ??= []).push({ id: "m-u", username: "m-u", name: "m-u", createdAt: new Date().toISOString() }); d.grants.push({ id: "g-wake", userId: "m-u", deviceId: id, access: "full", accepted: true, inviteUntil: 0, expiresAt: null });
  });
  const cookie = "__Host-remote_session=" + member;
  const dashboard = await (await api("/api/dashboard", "GET", undefined, cookie)).text();
  assert.ok(dashboard.includes(id), "the member sees the device");
  assert.ok(!dashboard.includes("02:aa:00:00:00:01") && !dashboard.includes("192.168.7"), "but not its network details");
  assert.ok(!(await (await api("/api/dashboard")).text()).includes("02:aa:00:00:00:01"), "nor does the owner's dashboard list");
  assert.equal((await api(`/api/devices/${id}/wake`, "GET", undefined, cookie)).status, 403);
  assert.equal((await wake(id, cookie)).status, 403);
  assert.equal((await api(`/api/devices/${id}/wake`, "GET", undefined, "")).status, 401);
  assert.equal((await wake(id, "")).status, 401);
  assert.equal((await api(`/api/devices/${id}/wake`, "POST", { confirm: true }, owner, "https://evil.example")).status, 403);

  const s = await state(id);
  assert.deepEqual(s.info?.adapters.map(a => a.network), ["192.168.7.20/24"]);
  assert.equal(s.info?.fastStartup, true);
  assert.ok(s.warnings.some(w => /Fast Startup/.test(w)));
  assert.equal(s.available, false);
  assert.match(s.reason ?? "", /Wake other computers on this network/);
  assert.equal((await wake(id, owner, {})).status, 400, "needs the dialog's confirmation");

  // A computer that stops sharing its details has them removed.
  const again = await connect(id, credential);
  assert.equal(load().devices.find(d => d.id === id)?.wake, undefined);
  await closed(again);
  assert.match((await state(id)).reason ?? "", /doesn’t know/);
});

test("the relay is an opted-in computer online on the same network, and it reports what it did", async () => {
  const target = await pair("Sleeper");
  const off = await pair("Bystander");
  const far = await pair("Elsewhere");
  const near = await pair("Neighbor");
  const sleeper = await connect(target.id, target.credential, { adapters: [
    adapter("02:bb:00:00:00:02", "192.168.50.30", 24, { media: "wifi" }), adapter("02:bb:00:00:00:01", "192.168.50.31")] });
  assert.equal((await state(target.id)).reason, "Sleeper is already online.");
  assert.equal((await wake(target.id)).status, 409);
  await closed(sleeper);

  // Online on the same network, but not opted in: never asked.
  const bystander = await connect(off.id, off.credential, { relay: false, adapters: [adapter("02:cc:00:00:00:01", "192.168.50.40")] });
  let s = await state(target.id);
  assert.equal(s.available, false);
  assert.deepEqual(s.relays, []);
  assert.equal((await wake(target.id)).status, 409);
  assert.equal(await next(bystander, 150), undefined, "nothing reached a computer that didn't opt in");

  // Opted in, but on another network.
  const elsewhere = await connect(far.id, far.credential, { relay: true, adapters: [adapter("02:dd:00:00:00:01", "192.168.51.40")] });
  s = await state(target.id);
  assert.equal(s.available, false);
  assert.match(s.reason ?? "", /Elsewhere can wake computers, but on a different network/);

  // Opted in and on the same network: the relay.
  const neighbor = await connect(near.id, near.credential, { relay: true, adapters: [adapter("02:ee:00:00:00:01", "192.168.50.2")] });
  s = await state(target.id);
  assert.equal(s.available, true);
  assert.deepEqual(s.relays, [{ id: near.id, name: "Neighbor" }]);
  assert.ok(s.warnings.some(w => /Wi-Fi/.test(w)) === false, "a wired adapter is known");

  const [res, request] = await Promise.all([wake(target.id), answer(neighbor, () => ({ result: "sent", packets: 6 }))]);
  assert.equal(request.target, target.id);
  assert.equal(request.broadcast, "192.168.50.255");
  assert.deepEqual(request.macs, ["02:bb:00:00:00:01", "02:bb:00:00:00:02"], "wired first, both on that network");
  assert.ok(Number(request.ttlMs) > 0 && Number(request.ttlMs) <= 60_000);
  assert.match(String(request.id), /^[0-9a-f]{32}$/);
  assert.equal(res.status, 200);
  const body = await res.json() as { result: string; via: string; relay: { name: string }; packets: number };
  assert.deepEqual([body.result, body.via, body.relay.name, body.packets], ["sent", "relay", "Neighbor", 6]);
  assert.equal(await next(elsewhere, 100), undefined);
  assert.equal(await next(bystander, 100), undefined);

  // A refusal, a silent relay and one that leaves are each reported and recorded.
  const [refused] = await Promise.all([wake(target.id), answer(neighbor, () => ({ result: "refused", reason: "Too many wake requests." }))]);
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /Neighbor refused: Too many wake requests/);
  const [silent] = await Promise.all([wake(target.id), answer(neighbor, () => undefined)]);
  assert.equal(silent.status, 504);
  // The answer to an expired request is ignored, and a stray answer is not mistaken for a new one.
  neighbor.send(JSON.stringify({ op: "wake-result", id: "0".repeat(32), result: "sent", packets: 3 }));

  // The fifth request for one computer in ten minutes is refused before anything is sent.
  const [fourth] = await Promise.all([wake(target.id), answer(neighbor, () => ({ result: "sent", packets: 6 }))]);
  assert.equal(fourth.status, 200);
  const limited = await wake(target.id);
  assert.equal(limited.status, 429);
  assert.equal(await next(neighbor, 150), undefined, "the limit stopped it at the dashboard");

  const log = await events();
  assert.ok(log.includes("Wake through Neighbor requested"));
  assert.ok(log.includes("Wake packet sent by Neighbor to 192.168.50.255"));
  assert.ok(log.includes("Wake refused by Neighbor: Too many wake requests."));
  assert.ok(log.includes("Wake not answered by Neighbor"));
  assert.ok(log.some(t => t.startsWith("Wake request refused: Sleeper is already online")));
  assert.ok(log.some(t => t.startsWith("Wake request refused: Too many wake requests for Sleeper")));

  // Turning the opt-in off withdraws the relay at once.
  report(neighbor, { relay: false, adapters: [adapter("02:ee:00:00:00:01", "192.168.50.2")] });
  await settle();
  assert.equal((await state(target.id)).available, false);
  await Promise.all([closed(neighbor), closed(elsewhere), closed(bystander)]);
});

test("a wake request carries at most as many MAC addresses as a relay accepts, the best ranked first", async () => {
  const target = await pair("Many adapters");
  const near = await pair("Many neighbor");
  const net = "192.168.70.";
  const sleeper = await connect(target.id, target.credential, { adapters: [
    adapter("02:a0:00:00:00:01", net + "11", 24, { media: "wifi" }),
    adapter("02:a0:00:00:00:02", net + "12", 24, { magic: "disabled" }),
    adapter("02:a0:00:00:00:03", net + "13"),
    adapter("02:a0:00:00:00:04", net + "14"),
    adapter("02:a0:00:00:00:05", net + "15", 24, { media: "other" }),
    adapter("02:a0:00:00:00:06", net + "16"),
  ] });
  await closed(sleeper);
  const relay = await connect(near.id, near.credential, { relay: true, adapters: [adapter("02:a1:00:00:00:01", net + "2")] });
  const [res, request] = await Promise.all([wake(target.id), answer(relay, () => ({ result: "sent", packets: 12 }))]);
  assert.equal(res.status, 200);
  assert.equal((request.macs as string[]).length, WAKE_MAX_MACS);
  assert.deepEqual(request.macs, ["02:a0:00:00:00:03", "02:a0:00:00:00:04", "02:a0:00:00:00:06", "02:a0:00:00:00:02"], "wired first, then those Windows says can wake");
  await closed(relay);
});

test("a finished empty report clears a computer's details, one still being read keeps them, and changes settle before they are written", async () => {
  const { id, credential } = await pair("Flappy");
  const a = adapter("02:ab:00:00:00:01", "192.168.60.10"), b = adapter("02:ab:00:00:00:02", "192.168.60.11");
  const host = await connect(id, credential, { adapters: [a] });
  const stored = () => load().devices.find(d => d.id === id)?.wake;
  const macs = () => stored()?.adapters.map(x => x.mac);
  const first = stored()!.updatedAt;
  assert.deepEqual(macs(), [a.mac], "the first details are written at once");
  // Adapters coming and going: nothing is written until the list has had time to settle...
  for (const list of [[b], [a], [b]]) {
    report(host, { adapters: list });
    await settle();
  }
  assert.equal(stored()!.updatedAt, first);
  assert.deepEqual(macs(), [a.mac]);
  // ...then the latest list is.
  await wait(1200);
  report(host, { adapters: [a, b] });
  await settle();
  assert.deepEqual(macs(), [a.mac, b.mac]);
  const written = stored()!.updatedAt;
  // The same adapters in another order aren't a change.
  await wait(1200);
  report(host, { adapters: [b, a] });
  await settle();
  assert.equal(stored()!.updatedAt, written);
  // Still reading Windows: kept.
  report(host, { adapters: null });
  await settle();
  assert.deepEqual(macs(), [a.mac, b.mac]);
  // Finished with no usable adapter: cleared, so no stale address is offered.
  await wait(1200);
  report(host, { adapters: [] });
  await settle();
  assert.equal(stored(), undefined);
  assert.match((await state(id)).reason ?? "", /already online/);
  await closed(host);
  assert.match((await state(id)).reason ?? "", /doesn’t know/);
});

test("a relay that disconnects mid-request is reported", async () => {
  const target = await pair("Desk");
  const near = await pair("Shelf");
  await closed(await connect(target.id, target.credential, { adapters: [adapter("02:ab:00:00:00:01", "10.20.0.5", 16)] }));
  const shelf = await connect(near.id, near.credential, { relay: true, adapters: [adapter("02:ab:00:00:00:02", "10.20.200.1", 16)] });
  const [res] = await Promise.all([wake(target.id), (async () => { await next(shelf); shelf.close(); })()]);
  assert.equal(res.status, 502);
  assert.ok((await events()).includes("Wake not answered: Shelf disconnected"));
});

test("REMOTE_WAKE_DIRECT lets the dashboard send the packet itself when no relay is there", async () => {
  const target = await pair("Lonely");
  await closed(await connect(target.id, target.credential, { adapters: [adapter("02:fe:00:00:00:01", "192.168.90.8")] }));
  assert.equal((await state(target.id)).available, false);
  const listener = createSocket("udp4");
  await new Promise<void>(resolve => listener.bind(0, "127.0.0.1", resolve));
  const got: Buffer[] = [];
  listener.on("message", data => got.push(data));
  process.env.REMOTE_WAKE_DIRECT = "1";
  process.env.REMOTE_TEST_WAKE_DIRECT_TO = "127.0.0.1:" + listener.address().port;
  // The dashboard server sends only to a network it is on itself.
  process.env.REMOTE_TEST_WAKE_INTERFACES = "10.9.0.2/16,192.168.90.20/24";
  try {
    const s = await state(target.id);
    assert.equal(s.available, true);
    assert.equal(s.direct, true);
    const res = await wake(target.id);
    assert.equal(res.status, 200);
    const body = await res.json() as { via: string; relay: null; broadcast: string };
    assert.deepEqual([body.via, body.relay, body.broadcast], ["direct", null, "192.168.90.255"]);
    for (let i = 0; i < 50 && !got.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(got[0], Buffer.from(magicPacket("02:fe:00:00:00:01")));
    assert.ok((await events()).includes("Wake packet sent by the dashboard server to 192.168.90.255"));
  } finally {
    delete process.env.REMOTE_WAKE_DIRECT;
    delete process.env.REMOTE_TEST_WAKE_DIRECT_TO;
    delete process.env.REMOTE_TEST_WAKE_INTERFACES;
    listener.close();
  }
});

test("REMOTE_WAKE_DIRECT refuses a broadcast address that isn't on one of the dashboard server's own networks", async () => {
  const target = await pair("Elsewhere");
  // A /30 the computer reports can name nearly any address as its broadcast: here, one on the internet.
  await closed(await connect(target.id, target.credential, { adapters: [adapter("02:fe:00:00:00:31", "203.0.113.5", 30)] }));
  const listener = createSocket("udp4");
  await new Promise<void>(resolve => listener.bind(0, "127.0.0.1", resolve));
  const got: Buffer[] = [];
  listener.on("message", data => got.push(data));
  process.env.REMOTE_WAKE_DIRECT = "1";
  process.env.REMOTE_TEST_WAKE_DIRECT_TO = "127.0.0.1:" + listener.address().port;
  process.env.REMOTE_TEST_WAKE_INTERFACES = "192.168.90.20/24";
  try {
    const s = await state(target.id);
    assert.equal(s.available, false);
    assert.equal(s.direct, false);
    const res = await wake(target.id);
    assert.equal(res.status, 409);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(got.length, 0, "nothing is sent");
    // The same server on that network may send to it.
    process.env.REMOTE_TEST_WAKE_INTERFACES = "192.168.90.20/24,203.0.113.6/30";
    assert.equal((await state(target.id)).direct, true);
    // With no interfaces at all, direct mode is never available.
    process.env.REMOTE_TEST_WAKE_INTERFACES = "";
    assert.equal((await state(target.id)).available, false);
  } finally {
    delete process.env.REMOTE_WAKE_DIRECT;
    delete process.env.REMOTE_TEST_WAKE_DIRECT_TO;
    delete process.env.REMOTE_TEST_WAKE_INTERFACES;
    listener.close();
  }
});
