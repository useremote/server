import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createTcp, type AddressInfo } from "node:net";
import { createServer as createTls } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The dashboard as it runs with a domain connected.
const dir = mkdtempSync(join(tmpdir(), "remote-domain-"));
process.env.REMOTE_AUTH_FILE = join(dir, "auth.json");
const { defaultSettings, writeSettings } = await import("./server-config.ts");
writeSettings(dir, { ...defaultSettings("proxy"), port: 5391, publicUrl: "https://remote.example.com" });
const { createApp } = await import("./app.ts");
const { config } = await import("./config.ts");
const { arrived, ask, checkDomain, CHECK_PATH, currentQuestion, forget, probe } = await import("./domain-check.ts");
const server = createApp().listen(5391, "127.0.0.1");
await once(server, "listening");
assert.equal((server.address() as AddressInfo).port, 5391);
after(() => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });

const LOCAL = "http://localhost:5391", PUBLIC = "https://remote.example.com";
/** What a tunnel does: the same request, with its own headers, at the local address. */
const tunnel = (url: string, init: RequestInit = {}) => fetch(url.replace(PUBLIC, "http://127.0.0.1:5391"), { ...init, headers: { ...init.headers, "x-forwarded-for": "203.0.113.9" } });
const open = async () => true;
const answer = (status: number, body = "", headers = {}) => async () => new Response(body, { status, headers });

test("a domain passes only when its request is answered by this server", async () => {
  const q = ask(dir);
  assert.deepEqual(await checkDomain(PUBLIC, q, tunnel, open), { state: "connected" });
  assert.ok(arrived(dir, q));

  const detail = async (get: Parameters<typeof checkDomain>[2], sockets = open) => {
    const r = await checkDomain(PUBLIC, q, get, sockets);
    assert.equal(r.state, "failed");
    const { problem, detail } = r as { problem: string; detail: string };
    return `${problem}: ${detail}`;
  };
  // Another program answers, even one that repeats the address it was asked for.
  assert.match(await detail(async (url) => new Response(url, { status: 200 })), /something else/);
  assert.match(await detail(answer(404)), /something else/);
  assert.match(await detail(answer(530)), /^behind: .*can't reach/);
  assert.match(await detail(tunnel, async () => false), /WebSockets/);
  const broken = (code: string) => async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); };
  assert.match(await detail(broken("ENOTFOUND")), /^name: /);
  assert.match(await detail(broken("ERR_TLS_CERT_ALTNAME_INVALID")), /^certificate: .*certificate/);
  assert.match(await detail(broken("ERR_SSL_WRONG_VERSION_NUMBER")), /^http: .*without a secure connection/);
  assert.match(await detail(broken("ECONNREFUSED")), /^silent: .*didn't answer/);
});

test("a sign-in page in front is recognised, and the browser's request finishes the check", async () => {
  const q = ask(dir);
  const login = answer(302, "", { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/remote.example.com" });
  assert.deepEqual(await checkDomain(PUBLIC, q, login, open), { state: "sign-in", by: "Cloudflare Access" });
  assert.ok(!arrived(dir, q), "nothing arrived yet");
  // From this computer past the tunnel, it proves nothing.
  assert.equal((await fetch(LOCAL + CHECK_PATH + q.id)).status, 200);
  assert.ok(!arrived(dir, q));
  assert.equal((await tunnel(PUBLIC + CHECK_PATH + q.id)).status, 200);
  assert.ok(arrived(dir, q));
});

test("an address that speaks plain http is told apart from one with a bad certificate", async () => {
  const problem = async (origin: string) => { const r = await checkDomain(origin, probe(dir)); return r.state === "failed" ? r.problem : r.state; };
  const plain = createHttp((_req, res) => res.end("hi")).listen(0, "127.0.0.1");
  await once(plain, "listening");
  const raw = createTcp((s) => { s.on("error", () => {}); s.end("HTTP/1.1 400 Bad Request\r\n\r\n"); }).listen(0, "127.0.0.1");
  await once(raw, "listening");
  const tls = createTls({}, () => {}).listen(0, "127.0.0.1"); // No certificate: the handshake fails, as Tailscale's does before HTTPS is on.
  await once(tls, "listening");
  const at = (s: { address(): unknown }) => `https://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    assert.equal(await problem(at(plain)), "http");
    assert.equal(await problem(at(raw)), "http");
    assert.equal(await problem(at(tls)), "certificate");
  } finally { plain.close(); plain.closeAllConnections(); raw.close(); tls.close(); }
});

test("a look at the address in use never finishes the check of another one", async () => {
  const q = ask(dir), look = probe(dir);
  assert.notEqual(look.id, q.id);
  assert.equal(probe(dir).id, look.id, "looks share one question");
  assert.deepEqual(await checkDomain(PUBLIC, look, tunnel, open), { state: "connected" });
  assert.ok(!arrived(dir, q), "nobody signed in at the new address");
  forget(dir);
  assert.equal((await tunnel(PUBLIC + CHECK_PATH + look.id)).status, 200, "and ending a check leaves looks alone");
});

test("only the current question is answered, and only while it stands", async () => {
  const q = ask(dir);
  assert.equal(currentQuestion(dir).id, q.id);
  assert.equal((await tunnel(PUBLIC + CHECK_PATH + "0".repeat(32))).status, 404);
  assert.ok(!(await (await tunnel(PUBLIC + CHECK_PATH)).text()).includes(q.answer));
  forget(dir);
  assert.equal((await tunnel(PUBLIC + CHECK_PATH + q.id)).status, 404);
});

test("beside a domain, this computer still signs in at the local address, and nobody else can claim it", async () => {
  assert.equal(config.localOrigin, LOCAL);
  const post = (base: string, origin: string, headers = {}) => fetch(base + "/api/auth/login/password", {
    method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify({ username: "a", password: "b" }),
  }).then((r) => r.status);
  assert.notEqual(await post(LOCAL, LOCAL), 403);
  assert.notEqual(await post("http://127.0.0.1:5391", PUBLIC), 403);
  assert.equal(await post(LOCAL, LOCAL, { "cf-connecting-ip": "203.0.113.9" }), 403, "through the tunnel, the local origin is a lie");
  assert.equal(await post("http://127.0.0.1:5391", LOCAL), 403, "and so it is under another host name");
  assert.equal(await post(LOCAL, "https://evil.example.com"), 403);
  assert.equal(await post(LOCAL, LOCAL.replace("http:", "https:")), 403, "https is another origin, and this request came over http");
});
