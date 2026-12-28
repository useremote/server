import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { decodeCode, encodeCode } from "./pairing-code.ts";
import { issueCode, redeem } from "./pair-for-tests.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-proxy-"));
process.env.REMOTE_AUTH_FILE = join(dir, "auth.json");
const free = createServer().listen(0, "127.0.0.1");
await once(free, "listening");
const port = (free.address() as { port: number }).port;
free.close();
const origin = "https://remote.example.com";
const { defaultSettings, writeSettings } = await import("./server-config.ts");
writeSettings(dir, { ...defaultSettings("proxy"), port, publicUrl: origin });
const { createApp } = await import("./app.ts");
const { createSession, load, update } = await import("./store.ts");
const server = createApp().listen(port, "127.0.0.1");
await once(server, "listening");
after(() => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const cookie = "__Host-remote_session=" + createSession(load().revision);
update(d => { for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });
const base = "http://127.0.0.1:" + port;

test("a public code also works once directly on this computer, never through the tunnel as localhost", async () => {
  const { code } = await issueCode(base, origin, cookie);
  const parts = decodeCode(code)!;
  assert.equal(parts.origin, origin);
  const host = "localhost:" + port;
  const local = encodeCode({ origin: "http://" + host, secret: parts.secret });
  const ws = base.replace("http:", "ws:");
  await assert.rejects(redeem(ws, local, { headers: { host, "cf-connecting-ip": "203.0.113.9" } }), { code: 4003 });
  await assert.rejects(redeem(ws, local), { code: 4003 });
  const enrolled = await redeem(ws, local, { headers: { host } });
  assert.equal(enrolled.expiresAt, undefined);
  await assert.rejects(redeem(ws, code), { code: 4003 });
});

test("Remote Connect redeems the public code on the same PC", { skip: !process.env.REMOTE_PROXY_E2E }, async () => {
  const { connectDir } = await import("../tests/connect-dir.ts");
  const { code } = await issueCode(base, origin, cookie);
  const status = join(dir, "Remote", "dashboard");
  mkdirSync(status, { recursive: true });
  writeFileSync(join(status, "server-status.json"), JSON.stringify({ mode: "proxy", origin, listen: "127.0.0.1:" + port }));
  const child = spawn("cargo", ["test", "--locked", "proxy_enroll_against_a_dashboard", "--", "--ignored"], {
    cwd: connectDir, windowsHide: true, stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, LOCALAPPDATA: dir, REMOTE_E2E_CODE: code, REMOTE_E2E_ORIGIN: base },
  });
  assert.equal((await once(child, "exit"))[0], 0);
  assert.ok(load().devices.some(device => device.name === "Proxy test"));
});
