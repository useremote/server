// The owner's terminal through a mock host socket and a mock browser. Nothing here runs a shell: the host side
// is a WebSocket this test answers itself.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const dir = mkdtempSync(join(tmpdir(), "remote-terminal-"));
const authFile = join(dir, "auth.json");
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: authFile, REMOTE_TEST_HEARTBEAT_MS: "100000",
  REMOTE_TEST_TERMINAL_ANSWER_MS: "400" });
const { createApp } = await import("./app.ts");
const { pairDevice } = await import("./pair-for-tests.ts");
const { load, update, createSession, hashToken, memberSession } = await import("./store.ts");
const { IDLE_MS, INPUT_MAX_BYTES, OUTPUT_CHUNK_BYTES, LIFETIME_MS } = await import("@remote/shared/terminal");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const ownerToken = createSession(load().revision);
const owner = "__Host-remote_session=" + ownerToken;
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

after(() => {
  Date.now = realNow;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function api(path: string, method = "GET", body?: object, cookie = owner, from = origin) {
  return fetch(base + path, { method, headers: { origin: from, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
}

/** The next text message on a socket, parsed, or undefined if none arrives in time. Binary frames are skipped. */
async function next(socket: WebSocket, ms = 4000, op?: string): Promise<Record<string, unknown> | undefined> {
  const signal = AbortSignal.timeout(ms);
  try {
    for (;;) {
      const [payload, binary] = await once(socket, "message", { signal });
      if (binary) continue;
      const m = JSON.parse(payload.toString());
      if (op && m.op !== op) continue;
      return m;
    }
  } catch {
    return undefined;
  }
}

async function pair(name: string) {
  update(d => { for (const s of Object.values(d.sessions)) if (s.member === undefined) s.verifiedAt = Date.now(); });
  const { deviceId, credential } = await pairDevice(base, origin, owner, name);
  return { id: deviceId, credential };
}

/** A mock host app: it proves its credential, then says whether it allows a terminal. */
async function connect(id: string, credential: string, terminal: boolean) {
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": id } });
  assert.equal((await next(host))?.op, "paired");
  report(host, terminal);
  await wait(50);
  return host;
}

function report(host: WebSocket, terminal: boolean, level?: string) {
  host.send(JSON.stringify({ op: "health", enabled: false, uptime: 1, monitors: [], terminal, ...(level ? { level } : {}) }));
}

async function ticket(id: string, cookie = owner) {
  const res = await api(`/api/devices/${id}/terminal`, "POST", {}, cookie);
  return { status: res.status, body: await res.json() as { ticket?: string; error?: string } };
}

type Browser = { socket: WebSocket; closed: Promise<{ code: number; reason: string }>; output: Buffer[]; texts: unknown[] };

/** A mock owner's page. It opens with a ticket and collects output. */
async function browser(id: string, ticketId: string | undefined, cookie = owner, size = { cols: 80, rows: 24 }): Promise<Browser> {
  const socket = new WebSocket(ws + "/api/terminal/" + id, { headers: { origin, cookie } });
  const output: Buffer[] = [];
  const texts: unknown[] = [];
  socket.on("message", (data, binary) => { if (binary) output.push(data as Buffer); else texts.push(JSON.parse(data.toString())); });
  const closed = new Promise<{ code: number; reason: string }>(resolve => socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  await once(socket, "open");
  socket.send(JSON.stringify({ t: "open", ticket: ticketId, ...size }));
  return { socket, closed, output, texts };
}

/** Opens a terminal the host accepts. Returns the browser and the terminal id the host saw. */
async function open(id: string, host: WebSocket, cookie = owner) {
  const t = (await ticket(id, cookie)).body.ticket!;
  const asked = next(host, 1000, "terminal-open");
  const b = await browser(id, t, cookie);
  const request = (await asked)!;
  host.send(JSON.stringify({ op: "terminal-opened", id: request.id }));
  for (let i = 0; i < 50 && b.texts.length < 2; i++) await wait(10);
  assert.deepEqual(b.texts, [{ t: "status", state: "opening" }, { t: "status", state: "open" }]);
  return { b, request, term: request.id as string };
}

async function events() {
  const data = await (await api("/api/dashboard")).json() as { events: { text: string; tag: string; kind: string }[] };
  return data.events;
}

test("a ticket requires verification in the last five minutes, including for legacy sessions", async () => {
  const { id, credential } = await pair("Verification");
  const host = await connect(id, credential, true);
  const token = createSession(load().revision);
  const cookie = "__Host-remote_session=" + token;
  assert.equal((await ticket(id, cookie)).status, 201);
  for (const verifiedAt of [undefined, Date.now() - 300_000, Date.now() + 60_000]) {
    update(d => { d.sessions[hashToken(token)]!.verifiedAt = verifiedAt; });
    assert.deepEqual(await ticket(id, cookie), { status: 403, body: { reverify: true } });
  }
  assert.equal((await ticket(id)).status, 201, "other sessions are independent");
  host.close();
});

test("members, even with Full Access, and people without a session never reach a terminal", async () => {
  const { id, credential } = await pair("Guarded");
  const host = await connect(id, credential, true);
  assert.equal((await api(`/api/devices/${id}/terminal`, "POST", {}, "")).status, 401);
  assert.equal((await api(`/api/devices/${id}/terminal`, "POST", {}, owner, "https://evil.example")).status, 403);
  const member = memberSession("m-u", d => {
    (d.members ??= []).push({ id: "m-u", username: "m-u", name: "m-u", createdAt: new Date().toISOString() }); d.grants.push({ id: "g1", userId: "m-u", deviceId: id, access: "full", accepted: true, inviteUntil: 0, expiresAt: null });
  });
  const cookie = "__Host-remote_session=" + member;
  assert.equal((await api("/api/dashboard", "GET", undefined, cookie)).status, 200, "signed-in member");
  // Members confirm themselves with their own factors, so these routes answer them. They still never open a terminal.
  for (const [path, status] of [["options", 409], ["verify", 400], ["password", 401]] as const) {
    assert.equal((await api("/api/auth/reverify/" + path, "POST", {}, cookie)).status, status);
  }
  const asked = await ticket(id, cookie);
  assert.equal(asked.status, 403);
  assert.match(asked.body.error ?? "", /doesn.t include the terminal/);
  assert.equal((await api(`/api/devices/${id}/terminal`, "GET", undefined, cookie)).status, 403);
  assert.equal((await api("/api/terminals", "GET", undefined, cookie)).status, 403);
  // The socket is refused before the upgrade, with or without a real ticket.
  const real = (await ticket(id)).body.ticket!;
  const refused = new WebSocket(ws + "/api/terminal/" + id, { headers: { origin, cookie } });
  const [, response] = await once(refused, "unexpected-response");
  assert.equal(response.statusCode, 403);
  const foreign = new WebSocket(ws + "/api/terminal/" + id, { headers: { origin: "https://evil.example", cookie: owner } });
  assert.equal((await once(foreign, "unexpected-response"))[1].statusCode, 403);
  assert.equal(await next(host, 200, "terminal-open"), undefined, "nothing reached the host");
  // The owner's real ticket still works once, after all that.
  const b = await browser(id, real);
  assert.equal((await next(host, 1000, "terminal-open"))?.op, "terminal-open");
  b.socket.close();
  await b.closed;
  const log = (await events()).filter(e => e.tag === "Terminal");
  assert.ok(log.some(e => e.text === "Terminal refused: not allowed" && e.kind === "security"), "the member's attempt is a security event");
  host.close();
});

test("the computer's opt-in, the lock and an offline computer refuse, with a reason the page can show", async () => {
  const { id, credential } = await pair("Opted out");
  let state = await (await api(`/api/devices/${id}/terminal`)).json() as { available: boolean; reason?: string };
  assert.equal(state.available, false);
  assert.match(state.reason ?? "", /Turn this device on/);
  assert.equal((await ticket(id)).status, 409);

  const host = await connect(id, credential, false);
  state = await (await api(`/api/devices/${id}/terminal`)).json() as typeof state;
  assert.equal(state.available, false);
  assert.match(state.reason ?? "", /turned off on the computer/);
  const off = await ticket(id);
  assert.equal(off.status, 409);
  assert.match(off.body.error ?? "", /turned off on the computer/);

  // Below Administrative the computer refuses the terminal whatever its switch says, and the reason names the level.
  report(host, false, "control");
  await wait(50);
  state = await (await api(`/api/devices/${id}/terminal`)).json() as typeof state;
  assert.equal(state.reason, "This computer allows Control at most. Change it in Remote Connect on that computer.");

  report(host, true, "administrative");
  await wait(50);
  state = await (await api(`/api/devices/${id}/terminal`)).json() as typeof state;
  assert.equal(state.available, true);

  // A ticket taken before the opt-in was withdrawn is refused when it is used.
  const early = (await ticket(id)).body.ticket!;
  report(host, false);
  await wait(50);
  const b = await browser(id, early);
  const closed = await b.closed;
  assert.equal(closed.code, 4003);
  assert.match(closed.reason, /turned off/);

  // The computer refuses itself, as it does under its emergency lock whatever it last reported.
  report(host, true);
  await wait(50);
  const t = (await ticket(id)).body.ticket!;
  const asked = next(host, 1000, "terminal-open");
  const locked = await browser(id, t);
  const request = (await asked)!;
  host.send(JSON.stringify({ op: "terminal-closed", id: request.id, reason: "refused", detail: "The emergency lock is on." }));
  const refusal = await locked.closed;
  assert.equal(refusal.code, 4003);
  assert.match(refusal.reason, /refused by the computer: The emergency lock is on/);

  // The lock and Disconnect both drop the link: the computer is offline.
  host.close();
  await wait(50);
  assert.equal((await ticket(id)).status, 409);
  const log = (await events()).map(e => e.text);
  assert.ok(log.includes("Terminal refused by the computer: The emergency lock is on."));
  assert.ok(log.some(t => t.startsWith("Terminal refused: The terminal is turned off on the computer")));
});

test("a terminal relays input and output, never logs either, and the owner ends it", async () => {
  const { id, credential } = await pair("Lab");
  const host = await connect(id, credential, true);
  const { b, request, term } = await open(id, host);
  assert.deepEqual(Object.keys(request).sort(), ["cols", "expiresAt", "id", "op", "owner", "rows", "ttlMs"]);
  assert.deepEqual([request.cols, request.rows, request.owner], [80, 24, "Owner"]);
  assert.match(term, /^[a-f0-9]{32}$/);

  // One terminal per computer.
  const second = await ticket(id);
  assert.equal(second.status, 409);
  assert.match(second.body.error ?? "", /already open/);

  const typed = next(host, 1000, "terminal-input");
  b.socket.send(JSON.stringify({ t: "input", data: "echo secret-typed-words\r" }));
  assert.deepEqual(await typed, { op: "terminal-input", id: term, data: "echo secret-typed-words\r" });
  const resized = next(host, 1000, "terminal-resize");
  b.socket.send(JSON.stringify({ t: "resize", cols: 120, rows: 40 }));
  assert.deepEqual(await resized, { op: "terminal-resize", id: term, cols: 120, rows: 40 });

  host.send(JSON.stringify({ op: "terminal-output", id: term, data: Buffer.from("secret-shown-output\r\n").toString("base64") }));
  // Output for another terminal, malformed output and oversized output never reach the browser.
  host.send(JSON.stringify({ op: "terminal-output", id: "0".repeat(32), data: Buffer.from("other").toString("base64") }));
  host.send(JSON.stringify({ op: "terminal-output", id: term, data: "not base64!" }));
  host.send(JSON.stringify({ op: "terminal-output", id: term, data: Buffer.alloc(OUTPUT_CHUNK_BYTES + 1, 65).toString("base64") }));
  await wait(100);
  assert.equal(Buffer.concat(b.output).toString(), "secret-shown-output\r\n");

  const listed = await (await api("/api/terminals")).json() as { id: string; deviceId: string; state: string }[];
  assert.deepEqual(listed.map(t => [t.id, t.deviceId, t.state]), [[term, id, "open"]]);

  const told = next(host, 1000, "terminal-close");
  b.socket.send(JSON.stringify({ t: "end" }));
  assert.deepEqual(await told, { op: "terminal-close", id: term, reason: "owner" });
  const closed = await b.closed;
  assert.equal(closed.code, 4001);
  assert.deepEqual(await (await api("/api/terminals")).json(), []);

  const log = await events();
  const mine = log.filter(e => e.tag === "Terminal").map(e => e.text);
  assert.ok(mine.includes("Terminal opened"));
  assert.ok(mine.includes("Terminal closed: ended in the dashboard"));
  assert.ok(log.filter(e => e.tag === "Terminal").every(e => e.kind === "security"));
  // Neither what was typed nor what was shown is anywhere in the journal or the account file.
  const journal = readFileSync(authFile + ".activity.sqlite");
  for (const secret of ["secret-typed-words", "secret-shown-output"]) {
    assert.ok(!journal.includes(secret), `${secret} not in the journal`);
    assert.ok(!readFileSync(authFile, "utf8").includes(secret));
  }
  host.close();
});

test("ending from the Sessions page, a host disconnect and the computer's own end close the terminal", async () => {
  const { id, credential } = await pair("Ends");
  let host = await connect(id, credential, true);
  let { b, term } = await open(id, host);
  const told = next(host, 1000, "terminal-close");
  assert.equal((await api(`/api/terminals/${term}`, "DELETE")).status, 204);
  assert.equal((await told)?.reason, "owner");
  assert.equal((await b.closed).code, 4001);
  assert.equal((await api(`/api/terminals/${term}`, "DELETE")).status, 404);

  ({ b, term } = await open(id, host));
  host.send(JSON.stringify({ op: "terminal-closed", id: term, reason: "local" }));
  const local = await b.closed;
  assert.equal(local.code, 4001);
  assert.match(local.reason, /ended on the computer/);

  ({ b } = await open(id, host));
  host.close();
  assert.equal((await b.closed).code, 4012);

  host = await connect(id, credential, true);
  ({ b, term } = await open(id, host));
  // The computer stops allowing it: its next health report ends the terminal even if its own message is lost.
  report(host, false);
  const disabled = await b.closed;
  assert.equal(disabled.code, 4003);
  const log = (await events()).map(e => e.text);
  for (const text of ["Terminal closed: ended on the computer", "Terminal closed: the computer disconnected", "Terminal closed: turned off on the computer"])
    assert.ok(log.includes(text), text);
  host.close();
});

test("signing out or revoking the owner's browser ends its terminal", async () => {
  const { id, credential } = await pair("Revoked");
  const host = await connect(id, credential, true);
  const token = createSession(load().revision);
  const cookie = "__Host-remote_session=" + token;
  const t = (await ticket(id, cookie)).body.ticket!;
  const asked = next(host, 1000, "terminal-open");
  const b = await browser(id, t, cookie);
  host.send(JSON.stringify({ op: "terminal-opened", id: (await asked)!.id }));
  await wait(100);
  // Revoked from another of the owner's browsers.
  const list = await (await api("/api/browsers")).json() as { id: string; current: boolean; created: string }[];
  const other = list.filter(x => !x.current).sort((a, b) => b.created.localeCompare(a.created))[0]!;
  const told = next(host, 1000, "terminal-close");
  assert.equal((await api(`/api/browsers/${other.id}`, "DELETE")).status, 204);
  assert.equal((await told)?.reason, "signed-out");
  const closed = await b.closed;
  assert.equal(closed.code, 4001);
  assert.match(closed.reason, /sign-in ended/);
  assert.ok((await events()).some(e => e.text === "Terminal closed: the sign-in ended"));
  host.close();
});

test("tickets are single use and bound, and sizes, input and time are limited", async () => {
  const { id, credential } = await pair("Limits");
  const host = await connect(id, credential, true);

  // A ticket works once, only for its session and device, and expires.
  const used = (await ticket(id)).body.ticket!;
  let b = await browser(id, used);
  const request = (await next(host, 1000, "terminal-open"))!;
  host.send(JSON.stringify({ op: "terminal-closed", id: request.id, reason: "error" }));
  await b.closed;
  b = await browser(id, used);
  assert.match((await b.closed).reason, /expired or was already used/);
  const other = "__Host-remote_session=" + createSession(load().revision);
  b = await browser(id, (await ticket(id)).body.ticket!, other);
  assert.match((await b.closed).reason, /expired or was already used/, "another session's ticket");
  const late = (await ticket(id)).body.ticket!;
  offset += 11_000;
  b = await browser(id, late);
  assert.match((await b.closed).reason, /expired or was already used/);
  // A size out of range is refused before anything reaches the computer.
  b = await browser(id, (await ticket(id)).body.ticket!, owner, { cols: 10_000, rows: 24 });
  assert.equal((await b.closed).code, 4003);
  assert.equal(await next(host, 200, "terminal-open"), undefined);

  // The computer must answer in time.
  b = await browser(id, (await ticket(id)).body.ticket!);
  assert.match((await b.closed).reason, /didn't answer/);

  // Oversized input, an oversized message and bad sizes end the terminal.
  let opened = await open(id, host);
  opened.b.socket.send(JSON.stringify({ t: "input", data: "x".repeat(INPUT_MAX_BYTES + 1) }));
  assert.match((await opened.b.closed).reason, /invalid message/);
  opened = await open(id, host);
  const dropped = next(host, 1000, "terminal-close");
  opened.b.socket.send("x".repeat(64 * 1024));
  assert.ok([1006, 1009].includes((await opened.b.closed).code), "past the socket's message limit");
  assert.equal((await dropped)?.id, opened.term, "the computer is told");
  opened = await open(id, host);
  opened.b.socket.send(JSON.stringify({ t: "resize", cols: 80, rows: 1000 }));
  assert.match((await opened.b.closed).reason, /invalid message/);

  // Input is rate limited: a burst passes, a flood ends the terminal.
  opened = await open(id, host);
  const chunk = "y".repeat(INPUT_MAX_BYTES);
  for (let i = 0; i < 40; i++) opened.b.socket.send(JSON.stringify({ t: "input", data: chunk }));
  assert.match((await opened.b.closed).reason, /input limit exceeded/);

  // No input for the idle limit, or the lifetime, ends it.
  opened = await open(id, host);
  offset += IDLE_MS;
  assert.match((await opened.b.closed).reason, /idle timeout/);
  assert.equal((await ticket(id)).status, 403);
  update(d => { d.sessions[hashToken(ownerToken)]!.verifiedAt = Date.now(); });
  opened = await open(id, host);
  for (let i = 0; i < Math.ceil(LIFETIME_MS / (IDLE_MS - 60_000)); i++) {
    offset += IDLE_MS - 60_000;
    opened.b.socket.send(JSON.stringify({ t: "input", data: "z" }));
    await wait(20);
  }
  assert.match((await opened.b.closed).reason, /time limit/);
  update(d => { d.sessions[hashToken(ownerToken)]!.verifiedAt = Date.now(); });
  const log = (await events()).map(e => e.text);
  for (const text of ["Terminal closed: idle timeout", "Terminal closed: time limit reached", "Terminal closed: error: input limit exceeded"])
    assert.ok(log.includes(text), text);
  host.close();
});

test("a resize before the computer confirms is sent on confirmation, and resizes are throttled with the last one kept", async () => {
  const { id, credential } = await pair("Resize");
  const host = await connect(id, credential, true);
  const asked = next(host, 1000, "terminal-open");
  const b = await browser(id, (await ticket(id)).body.ticket!);
  const request = (await asked)!;
  // The page changed size while the shell was starting.
  b.socket.send(JSON.stringify({ t: "resize", cols: 100, rows: 30 }));
  await wait(50);
  const resized = next(host, 1000, "terminal-resize");
  host.send(JSON.stringify({ op: "terminal-opened", id: request.id }));
  assert.deepEqual(await resized, { op: "terminal-resize", id: request.id, cols: 100, rows: 30 });
  // A burst of resizes reaches the computer as at most one now and the last one shortly after.
  const seen: unknown[] = [];
  const collect = (data: Buffer) => { const m = JSON.parse(data.toString()); if (m.op === "terminal-resize") seen.push([m.cols, m.rows]); };
  host.on("message", collect);
  await wait(120);
  for (let i = 0; i < 20; i++) b.socket.send(JSON.stringify({ t: "resize", cols: 60 + i, rows: 20 }));
  await wait(300);
  host.off("message", collect);
  assert.ok(seen.length <= 2, `resizes are throttled: ${JSON.stringify(seen)}`);
  assert.deepEqual(seen.at(-1), [79, 20], "the last size wins");
  b.socket.send(JSON.stringify({ t: "end" }));
  await b.closed;
  host.close();
});

test("the page's automatic answers don't count as activity, and only answers may be marked so", async () => {
  const { id, credential } = await pair("Answers");
  const host = await connect(id, credential, true);
  update(d => { d.sessions[hashToken(ownerToken)]!.verifiedAt = Date.now(); });
  let opened = await open(id, host);
  const relayed = next(host, 1000, "terminal-input");
  opened.b.socket.send(JSON.stringify({ t: "input", data: "\u001b[3;1R", auto: true }));
  assert.deepEqual(await relayed, { op: "terminal-input", id: opened.term, data: "\u001b[3;1R", auto: true }, "the computer is told too");
  const typed = next(host, 1000, "terminal-input");
  opened.b.socket.send(JSON.stringify({ t: "input", data: "ls\r" }));
  assert.deepEqual(await typed, { op: "terminal-input", id: opened.term, data: "ls\r" });
  // Only automatic answers after the last key: the idle limit still ends it.
  offset += IDLE_MS - 60_000;
  opened.b.socket.send(JSON.stringify({ t: "input", data: "\u001b[?1;0c", auto: true }));
  await wait(50);
  offset += 61_000;
  assert.match((await opened.b.closed).reason, /idle timeout/);
  // Typing can't pass as an answer.
  update(d => { d.sessions[hashToken(ownerToken)]!.verifiedAt = Date.now(); });
  opened = await open(id, host);
  opened.b.socket.send(JSON.stringify({ t: "input", data: "rm -r ~\r", auto: true }));
  assert.match((await opened.b.closed).reason, /invalid message/);
  host.close();
});

test("a flood of small messages ends the terminal", async () => {
  const { id, credential } = await pair("Flood");
  const host = await connect(id, credential, true);
  update(d => { d.sessions[hashToken(ownerToken)]!.verifiedAt = Date.now(); });
  const opened = await open(id, host);
  for (let i = 0; i < 600; i++) opened.b.socket.send(JSON.stringify({ t: "resize", cols: 80 + (i % 2), rows: 24 }));
  assert.match((await opened.b.closed).reason, /too many messages/);
  host.close();
});

test("removing the device or turning hosting off ends the terminal", async () => {
  const { id, credential } = await pair("Removed");
  const host = await connect(id, credential, true);
  let { b } = await open(id, host);
  update(d => { d.server.native_host_enabled = false; });
  assert.match((await b.closed).reason, /hosting was turned off/);
  update(d => { d.server.native_host_enabled = true; });
  ({ b } = await open(id, host));
  assert.equal((await api(`/api/devices/${id}`, "DELETE")).status, 204);
  assert.match((await b.closed).reason, /removed/);
  host.close();
});

test("Admins, and Users who were given the terminal, open one; other Users and View Only never do", async () => {
  const { id, credential } = await pair("Roles");
  const host = await connect(id, credential, true);
  const person = (username: string, access: "view" | "user" | "full", permissions: Record<string, boolean>, role?: "Admin") =>
    "__Host-remote_session=" + memberSession(username, d => {
      (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString(), ...(role ? { role } : {}) });
      d.grants.push({ id: "g-" + username, userId: username, deviceId: id, access, accepted: true, inviteUntil: 0, expiresAt: null, permissions,
        ...(role ? { permissions: { clipboard: true, files: true, elevated: true, terminal: true } } : {}) } as never);
    });
  const admin = person("terminal-admin", "full", { clipboard: true, files: true, elevated: true, terminal: true }, "Admin");
  const allowed = person("terminal-user", "user", { terminal: true });
  const plain = person("plain-user", "user", { terminal: false });
  const looking = person("looking-user", "view", { terminal: true });

  assert.equal((await ticket(id, admin)).status, 201, "an Admin has the terminal");
  assert.equal((await ticket(id, allowed)).status, 201, "a User with Control and the permission has it");
  for (const cookie of [plain, looking]) {
    const refused = await ticket(id, cookie);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error ?? "", /doesn.t include the terminal/);
    assert.equal((await api("/api/terminals", "GET", undefined, cookie)).status, 403);
  }
  assert.equal((await api("/api/terminals", "GET", undefined, allowed)).status, 200);

  // A User's terminal really opens, ends when the permission is withdrawn, and is recorded under their name.
  const { b } = await open(id, host, allowed);
  update(d => { d.grants.find(g => g.userId === "terminal-user")!.permissions = { terminal: false }; });
  assert.match((await b.closed).reason, /signed out|sign-in ended|no longer/i);
  // An Admin's opens too; the Admin and the Owner can end each other's terminal.
  const { b: theirs } = await open(id, host, admin);
  theirs.socket.close();
  await theirs.closed;
  // A device that asks for approval each time keeps a User's terminal out, as it keeps their files out.
  update(d => { d.grants.find(g => g.userId === "terminal-user")!.permissions = { terminal: true }; (d as unknown as { devicePolicies: Record<string, unknown> }).devicePolicies = { [id]: { requireApproval: true } }; });
  assert.equal((await ticket(id, allowed)).status, 403);
  assert.equal((await ticket(id, admin)).status, 201, "Admins and the Owner are never asked");
  update(d => { (d as unknown as { devicePolicies: Record<string, unknown> }).devicePolicies = {}; });
  // A User sees who has a terminal open, but another person's address and client are for Admins and the Owner.
  const { b: adminTerm } = await open(id, host, admin);
  type Row = { userId: string; ip: string; client: string };
  const byUser = (await (await api("/api/terminals", "GET", undefined, allowed)).json() as Row[]).find(t => t.userId === "terminal-admin");
  assert.ok(byUser, "the User sees the Admin's terminal on a device they reach");
  assert.deepEqual([byUser.ip, byUser.client], ["", ""], "without the Admin's address or client");
  const byOwner = (await (await api("/api/terminals")).json() as Row[]).find(t => t.userId === "terminal-admin");
  assert.ok(byOwner?.ip, "the Owner sees the address");
  // Nor does a User see terminals on devices they can't reach.
  update(d => { d.grants.find(g => g.userId === "terminal-user")!.deviceId = "elsewhere"; d.devices.push({ id: "elsewhere", name: "Elsewhere", type: "laptop", ownerId: "owner", settings: {} } as never); });
  const elsewhere = await api("/api/terminals", "GET", undefined, allowed);
  assert.equal(elsewhere.status, 200);
  assert.deepEqual(await elsewhere.json(), [], "the terminal on a device they don't reach isn't listed");
  update(d => { d.grants.find(g => g.userId === "terminal-user")!.deviceId = id; d.devices = d.devices.filter(x => x.id !== "elsewhere"); });
  adminTerm.socket.close();
  await adminTerm.closed;
  const log = (await events()).filter(e => e.tag === "Terminal");
  assert.ok(log.some(e => /terminal-user|Terminal/.test(e.text)));
  host.close();
});

test("revoking access ends an open terminal at once: View Only, the permission, an end date, or the account itself", async () => {
  const { id, credential } = await pair("Revoked");
  const host = await connect(id, credential, true);
  const person = (username: string) => "__Host-remote_session=" + memberSession(username, d => {
    (d.members ??= []).push({ id: username, username, name: username, createdAt: new Date().toISOString() });
    d.grants.push({ id: "g-" + username, userId: username, deviceId: id, access: "user", accepted: true, inviteUntil: 0, expiresAt: null, permissions: { terminal: true } } as never);
  });
  const revoke: [string, (d: ReturnType<typeof load>, username: string) => void][] = [
    ["moved to View Only", (d, u) => { d.grants.find(g => g.userId === u)!.access = "view"; }],
    ["the terminal permission removed", (d, u) => { d.grants.find(g => g.userId === u)!.permissions = { terminal: false }; }],
    ["access ended", (d, u) => { d.grants.find(g => g.userId === u)!.expiresAt = Date.now() - 1; }],
    ["the account deleted", (d, u) => { d.grants = d.grants.filter(g => g.userId !== u); d.members = d.members!.filter(m => m.id !== u); for (const [k, s] of Object.entries(d.sessions)) if (s.member === u) delete d.sessions[k]; }],
    ["the device unshared", (d, u) => { d.grants = d.grants.filter(g => g.userId !== u); }],
  ];
  for (const [why, change] of revoke) {
    const username = "revoked-" + why.replace(/\W+/g, "-");
    const cookie = person(username);
    const { b } = await open(id, host, cookie);
    const before = Date.now();
    update(d => change(d, username));
    // The next message is refused, and the page is told straight away without waiting for the clock.
    const ended = await Promise.race([b.closed, wait(2000).then(() => undefined)]);
    assert.ok(ended, why + ": the terminal closed");
    assert.ok(Date.now() - before < 2000, why + ": at once");
    assert.equal((await ticket(id, cookie)).status === 201, false, why + ": no new terminal");
    assert.equal((await api(`/api/devices/${id}/allowed?action=terminal`, "GET", undefined, cookie)).status === 204, false, why + ": the page is told");
  }
  host.close();
});

test("nothing passes a terminal, either way, once the grant's time is over", async () => {
  for (const way of ["output", "input"]) {
    const { id, credential } = await pair("Deadline " + way);
    const host = await connect(id, credential, true);
    const user = "t-" + way;
    const token = memberSession(user, d => {
      (d.members ??= []).push({ id: user, username: user, name: user, createdAt: new Date().toISOString() });
      d.grants.push({ id: "g-" + user, userId: user, deviceId: id, access: "user", permissions: { terminal: true }, accepted: true, inviteUntil: 0, expiresAt: Date.now() + 60_000 });
    });
    const { b, term } = await open(id, host, "__Host-remote_session=" + token);
    const heard: unknown[] = [];
    host.on("message", m => heard.push(JSON.parse(m.toString()).op));
    offset += 60_001;
    // Sent before the next timed check.
    if (way === "output") host.send(JSON.stringify({ op: "terminal-output", id: term, data: Buffer.from("late").toString("base64") }));
    else b.socket.send(JSON.stringify({ t: "input", data: "late" }));
    await b.closed;
    assert.equal(b.output.length, 0);
    await wait(50);
    assert.ok(!heard.includes("terminal-input"));
    host.close();
  }
});
