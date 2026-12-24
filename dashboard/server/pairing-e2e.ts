// Real enrollment, end to end: this dashboard serves HTTPS with the EC test certificate (apps/desktop/tests/fixtures)
// on 127.0.0.1, issues a pairing code as the Owner would, and Remote Connect's own enroll code
// (bridge.rs pinned_enroll_against_a_dashboard) redeems it over the network. Nothing is mocked on either side.
//
//   node apps/dashboard/server/pairing-e2e.ts
//
// Needs Rust (cargo) on PATH. Builds and runs the host test at below-normal priority on Windows. It saves a test
// credential in Credential Manager and deletes it again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:https";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = new URL("../../desktop/tests/fixtures/", import.meta.url);
const cert = new X509Certificate(readFileSync(new URL("pinned-ec.der", fixtures))).toString();
const key = createPrivateKey({ key: readFileSync(new URL("pinned-ec.key.der", fixtures)), format: "der", type: "pkcs8" })
  .export({ type: "pkcs8", format: "pem" }).toString();

const free = netServer().listen(0, "127.0.0.1");
await once(free, "listening");
const port = (free.address() as { port: number }).port;
free.close();
const origin = `https://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), "remote-e2e-"));
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });

const { createApp } = await import("./app.ts");
const { load, update, createSession } = await import("./store.ts");
const { pinOf, setServerPin } = await import("./pairing-pin.ts");
const server = createApp({ tls: { key, cert } }).listen(port, "127.0.0.1");
await once(server, "listening");
setServerPin(pinOf(cert));

let failed = false;
try {
  update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
  const cookie = "__Host-remote_session=" + createSession(load().revision);
  update(d => { for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });
  // The fixture certificate is the only CA this request trusts.
  const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(origin + "/api/devices/codes", { method: "POST", ca: cert, headers: { origin, cookie, "content-type": "application/json" } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ removeAfter: "1h" }));
  });
  assert.equal(response.status, 201);
  const issued = JSON.parse(response.body) as { code: string; pinned: boolean };
  assert.equal(issued.pinned, true);

  const desktop = fileURLToPath(new URL("../../desktop/", import.meta.url));
  const args = ["test", "--locked", "pinned_enroll_against_a_dashboard", "--", "--ignored", "--nocapture"];
  // Below normal on Windows, so a build never competes with whatever else this computer is doing.
  const child = process.platform === "win32"
    ? spawn("cmd", ["/c", "start", "/belownormal", "/b", "/wait", "cargo", ...args], { cwd: desktop, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, REMOTE_E2E_ORIGIN: origin, REMOTE_E2E_CODE: issued.code } })
    : spawn("cargo", args, { cwd: desktop, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, REMOTE_E2E_ORIGIN: origin, REMOTE_E2E_CODE: issued.code } });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; process.stdout.write(chunk); });
  const [code] = await once(child, "exit") as [number];
  assert.equal(code, 0, "the host test failed");
  assert.match(output, /test result: ok\. 1 passed/);

  // The dashboard's side of the same pairing: one temporary device, owned by the issuer, and the code is gone.
  const deviceId = /E2E deviceId=([A-Za-z0-9_-]+) temporary=true/.exec(output)?.[1];
  assert.ok(deviceId, "the host reports a temporary pairing");
  const device = load().devices.find(d => d.id === deviceId);
  assert.equal(device?.name, "E2E");
  assert.equal(device?.ownerId, "owner");
  assert.ok(device?.expiresAt && device.expiresAt > Date.now() && device.expiresAt <= Date.now() + 3_600_000);
  assert.ok(!readFileSync(join(dir, "auth.json"), "utf8").includes(issued.code.slice(5)), "the code is never saved");
  console.log("pairing e2e: ok");
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  setServerPin(null);
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
