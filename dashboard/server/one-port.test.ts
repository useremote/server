// http and https on one port (one-port.ts), as this computer, a tunnel and Remote Connect use it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { connect as tcp, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const PORT = 5398;
const dir = mkdtempSync(join(tmpdir(), "remote-one-port-"));
process.env.REMOTE_AUTH_FILE = join(dir, "auth.json");
const { defaultSettings, writeSettings } = await import("./server-config.ts");
writeSettings(dir, { ...defaultSettings("local"), port: PORT });
const { config } = await import("./config.ts");
const { startServer } = await import("./app.ts");
const { ensureCertificate } = await import("./tls.ts");
const { ensureLocalhost, localhostContext } = await import("./localhost-certificate.ts");
const { acceptTls, pendingLimits, pendingNow } = await import("./one-port.ts");
const { load, update, createSession } = await import("./store.ts");
const { issueCode, redeem } = await import("./pair-for-tests.ts");
const { decodeCode } = await import("./pairing-code.ts");

const own = ensureLocalhost(dir), lan = ensureCertificate(dir);
after(() => rmSync(dir, { recursive: true, force: true }));

type Answer = { status: number; body: string; headers: http.IncomingHttpHeaders };
function ask(url: string, { method = "GET", headers = {}, body, agent, ca = own.cert }: { method?: string; headers?: Record<string, string>; body?: string | Buffer; agent?: http.Agent; ca?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).request(url, { method, headers, agent: agent ?? false, ...(url.startsWith("https:") ? { ca, ...(url.includes("//localhost:") ? { servername: "localhost" } : {}) } : {}) }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode!, body: text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("a port answers http and https alike: bodies, kept connections and WebSockets", async () => {
  const server = http.createServer((req, res) => {
    let size = 0;
    req.on("data", (c: Buffer) => { size += c.length; });
    req.on("end", () => res.end(`${(req.socket as { encrypted?: boolean }).encrypted ? "https" : "http"} ${size}`));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (ws) => ws.on("message", (m, binary) => ws.send(m, { binary })));
  const replace = acceptTls(server, { key: lan.key, cert: lan.cert, localhost: localhostContext(dir) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const count = () => new Promise<number>((r) => server.getConnections((_e, n) => r(n)));
  try {
    const big = Buffer.alloc(3 << 20, 7);
    for (const scheme of ["http", "https"]) {
      const agent = new (scheme === "http" ? http : https).Agent({ keepAlive: true, maxSockets: 1 });
      for (const [body, want] of [[undefined, 0], [big, big.length], ["x", 1]] as const)
        assert.equal((await ask(`${scheme}://localhost:${port}/`, { method: "POST", body, agent })).body, `${scheme} ${want}`);
      assert.equal(await count(), 1, "one connection, kept");
      agent.destroy();
      const ws = new WebSocket(`${scheme === "http" ? "ws" : "wss"}://localhost:${port}/`, { ca: own.cert });
      await once(ws, "open");
      ws.send(big);
      const [echo] = await once(ws, "message") as [Buffer];
      assert.ok(echo.equals(big), scheme);
      ws.close();
      await once(ws, "close");
    }
    // Each name gets its certificate, and a replaced one is used from then on.
    const pinOf = (servername: string) => new Promise<string>((resolve, reject) => {
      const s = tlsConnect({ port, host: "127.0.0.1", servername, rejectUnauthorized: false }, () => { resolve(s.getPeerX509Certificate()!.fingerprint256); s.destroy(); });
      s.on("error", reject);
    });
    assert.notEqual(await pinOf("localhost"), await pinOf("other"));
    assert.equal(await pinOf("other"), lan.info.fingerprint);
    const next = ensureCertificate(dir, { force: true });
    replace(next);
    assert.equal(await pinOf("other"), next.info.fingerprint);
    // A connection that says nothing, one that hangs up and one that isn't either are nobody's problem.
    const silent = tcp(port, "127.0.0.1");
    await once(silent, "connect");
    const brief = tcp(port, "127.0.0.1", () => { brief.end(); });
    const garbage = tcp(port, "127.0.0.1");
    garbage.on("error", () => {}).resume();
    garbage.end(Buffer.from([0x16, 3, 1, 0, 5, 1, 2, 3, 4, 5]));
    await once(garbage, "close");
    assert.equal((await ask(`https://localhost:${port}/`)).status, 200);
    for (let i = 0; i < 50 && await count() > 1; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await count(), 1, "only the silent one is left");
    const gone = once(silent, "close");
    server.close();
    server.closeAllConnections();
    await gone;
  } finally {
    sockets.close();
    server.close();
    server.closeAllConnections();
  }
});

test("other computers never get plain http", async (t) => {
  const address = Object.values(networkInterfaces()).flatMap((l) => l ?? []).find((a) => a.family === "IPv4" && !a.internal)?.address;
  if (!address) return t.skip("no network");
  const server = http.createServer((_req, res) => res.end("ok"));
  acceptTls(server, { key: lan.key, cert: lan.cert });
  server.listen(0, address);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(ask(`http://${address}:${port}/`));
    assert.equal(await new Promise((resolve, reject) => {
      https.get(`https://${address}:${port}/`, { rejectUnauthorized: false, agent: false }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject);
    }), 200);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("the dashboard on this computer: https for the browser, http for tunnels and Remote Connect", async () => {
  config.origin = config.wantedOrigin; // As main.ts does once the certificate is there.
  const server = await startServer({ tls: { key: own.key, cert: own.cert, localhost: localhostContext(dir) } });
  const HTTP = `http://localhost:${PORT}`, HTTPS = `https://localhost:${PORT}`;
  try {
    assert.equal(config.origin, HTTPS);
    const login = (base: string, origin: string, headers = {}) => ask(base + "/api/auth/login/password", {
      method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify({ username: "a", password: "b" }),
    }).then((r) => r.status);
    assert.notEqual(await login(HTTPS, HTTPS), 403);
    assert.notEqual(await login(HTTP, HTTP), 403, "a page still open over http keeps working");
    assert.equal(await login(HTTPS, HTTP), 403);
    assert.equal(await login(HTTP, HTTP, { "x-forwarded-for": "203.0.113.9" }), 403, "not through a proxy");
    assert.equal(await login(HTTPS, "https://evil.example.com"), 403);
    assert.equal(await login(HTTP, HTTPS), 403, "each scheme is its own page");
    assert.equal(await login(HTTPS, HTTPS, { "x-forwarded-for": "203.0.113.9" }), 403);
    assert.equal(await login(HTTPS, HTTPS, { "x-forwarded-proto": "https" }), 403);
    assert.equal(await login(HTTPS, HTTPS, { host: "remote.example.com" }), 403);
    // A proxy's own address, once it is the dashboard's: over either scheme, with or without headers, and the local ones beside it.
    const domain = "https://remote.example.com";
    config.origin = domain;
    for (const base of [HTTP, HTTPS]) {
      for (const headers of [{ host: "remote.example.com", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" }, { host: "remote.example.com" }, {}])
        assert.notEqual(await login(base, domain, headers), 403);
      assert.notEqual(await login(base, base), 403);
      assert.equal(await login(base, base, { "x-forwarded-for": "203.0.113.9" }), 403);
    }
    assert.equal(await login(HTTP, HTTPS), 403);
    config.origin = HTTPS;
    // With no address in use, a tunnel's request is refused (unused-address.ts), and never sent elsewhere.
    const forwarded = await ask(HTTP + "/api/auth/session", { headers: { host: "remote.example.com", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" } });
    assert.deepEqual([forwarded.status, forwarded.headers.location], [403, undefined]);
    // An address set with REMOTE_ORIGIN has a proxy of its own, which may send any Host, whatever the saved mode says.
    Object.assign(config, { origin: domain, ownOrigin: true, mode: "lan" });
    assert.equal((await ask(HTTP + "/api/auth/session", { headers: { "x-forwarded-for": "203.0.113.9" } })).status, 200);
    Object.assign(config, { origin: HTTPS, ownOrigin: false, mode: "local" });

    update((d) => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
    const cookie = "__Host-remote_session=" + createSession(load().revision);
    update((d) => { for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });
    // One session at both addresses, and codes that Remote Connect here can use without knowing the certificate.
    for (const base of [HTTP, HTTPS]) assert.equal((JSON.parse((await ask(base + "/api/auth/session", { headers: { cookie } })).body) as { user?: unknown }).user !== null, true);
    const issued = JSON.parse((await ask(HTTPS + "/api/devices/codes", { method: "POST", headers: { origin: HTTPS, cookie, "content-type": "application/json" }, body: "{}" })).body) as { code: string; pinned: boolean };
    assert.deepEqual([decodeCode(issued.code)!.origin, issued.pinned], [HTTP, false]);
    assert.ok((await redeem(`ws://localhost:${PORT}`, issued.code)).credential);
    const again = await issueCode(HTTP, HTTP, cookie);
    assert.ok((await redeem(`ws://localhost:${PORT}`, again.code)).credential);
    // On a scheme's usual port a browser leaves it out. The code still names this server and carries no pin.
    for (const [port, configured, named] of [[443, "https://localhost", "http://localhost:443"], [80, "https://localhost:80", "http://localhost"]] as const) {
      Object.assign(config, { port, origin: configured });
      const code = await issueCode(HTTP, HTTP, cookie);
      assert.deepEqual([decodeCode(code.code)!.origin, code.pinned], [named, false]);
    }
    Object.assign(config, { port: PORT, origin: HTTPS });
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("REMOTE_HOST lets other computers in over https only, in every mode", async (t) => {
  const address = Object.values(networkInterfaces()).flatMap((l) => l ?? []).find((a) => a.family === "IPv4" && !a.internal)?.address;
  if (!address) return t.skip("no network");
  const host = config.host;
  Object.assign(config, { host: address });
  await assert.rejects(startServer(), /https/, "never without a certificate");
  Object.assign(config, { host });
  for (const [i, extra] of [{}, { REMOTE_ORIGIN: `http://localhost:${PORT}` }, { REMOTE_ORIGIN: "https://remote.example.com" }].entries()) {
    const own = join(dir, "host" + i);
    mkdirSync(own);
    const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
      env: { ...process.env, REMOTE_AUTH_FILE: join(own, "auth.json"), REMOTE_HOST: "0.0.0.0", REMOTE_PORT: String(PORT), REMOTE_LOG_FILE: "", ...extra }, stdio: ["ignore", "pipe", "pipe"],
    });
    const ended = once(child, "exit");
    try {
      let said = "";
      child.stderr.on("data", (c) => { said += c; });
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (c) => { said += c; if (said.includes("listening on")) resolve(); });
        void ended.then(() => reject(new Error(said)));
      });
      await assert.rejects(ask(`http://${address}:${PORT}/`));
      const cert = readFileSync(join(own, "tls", "server.crt"), "utf8");
      assert.equal((await ask(`https://${address}:${PORT}/api/auth/session`, { ca: cert })).status, 200, "a proxy there can check the certificate");
      assert.equal((await ask(`http://localhost:${PORT}/api/auth/session`)).status, 200);
      assert.match(said, /https only/);
    } finally {
      child.kill();
      await ended;
    }
  }
});

test("connections that never get anywhere have a limit and a deadline, and leave room for real ones", async () => {
  const limits = { ...pendingLimits };
  const server = http.createServer((_req, res) => res.end("ok"));
  acceptTls(server, { key: own.key, cert: own.cert, localhost: localhostContext(dir) });
  const address = Object.values(networkInterfaces()).flatMap((l) => l ?? []).find((a) => a.family === "IPv4" && !a.internal)?.address;
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const until = async (what: () => boolean) => { for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(what()); };
  const open: { closed: boolean; destroy(): void }[] = [];
  const hold = async (host: string, bytes?: Buffer) => {
    const socket = tcp(port, host);
    const held = { closed: false, destroy: () => socket.destroy() };
    socket.on("error", () => {}).on("close", () => { held.closed = true; }).resume();
    await once(socket, "connect");
    if (bytes) socket.write(bytes);
    open.push(held);
    return held;
  };
  const hello = Buffer.from([0x16, 3, 1, 2, 0]); // The start of a handshake whose rest never comes.
  try {
    // This computer: silent ones and unfinished handshakes share the limit, and the oldest makes room.
    pendingLimits.here = 64;
    for (let i = 0; i < 64; i++) await hold("127.0.0.1", i % 2 ? hello : undefined);
    await until(() => pendingNow().here === 64);
    // Many at once through a tunnel here, all from one address, still get in.
    assert.ok((await Promise.all(Array.from({ length: 40 }, (_, i) => ask(`http${i % 2 ? "s" : ""}://localhost:${port}/`)))).every((r) => r.status === 200));
    const dropped = () => open.filter((o) => o.closed).length;
    await until(() => dropped() > 0 && pendingNow().here + dropped() === 64);
    assert.ok(open.slice(0, dropped()).every((o) => o.closed), "only the oldest made room");
    open.forEach((o) => o.destroy());
    await until(() => pendingNow().here === 0);

    // Kept connections aren't counted.
    const agent = new https.Agent({ keepAlive: true });
    await ask(`https://localhost:${port}/`, { agent });
    assert.equal(pendingNow().here, 0);
    agent.destroy();

    // The deadline holds for one that keeps sending a little.
    pendingLimits.firstByteMs = pendingLimits.handshakeMs = 200;
    const silent = await hold("127.0.0.1"), slow = await hold("127.0.0.1", hello);
    const dripping = tcp(port, "127.0.0.1");
    dripping.on("error", () => {});
    dripping.write(hello);
    const more = setInterval(() => dripping.write(Buffer.from([1])), 40);
    const began = Date.now();
    await once(dripping.resume(), "close");
    clearInterval(more);
    assert.ok(Date.now() - began < 1500);
    await until(() => silent.closed && slow.closed && pendingNow().here === 0);
    Object.assign(pendingLimits, limits);

    // The network: one address has fewer places than all together, and none of this computer's.
    if (address) {
      pendingLimits.perAddress = 2;
      const theirs = [await hold(address), await hold(address), await hold(address)];
      await until(() => theirs[0]!.closed);
      assert.deepEqual([theirs[1]!.closed, theirs[2]!.closed, pendingNow()], [false, false, { here: 0, network: 2 }]);
    }
  } finally {
    Object.assign(pendingLimits, limits);
    open.forEach((o) => o.destroy());
    server.close();
    server.closeAllConnections();
  }
});
