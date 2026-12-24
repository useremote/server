// Pinned pairing: the code carries this server's pin, and Remote Connect connects only to that key. The secret is never sent.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-pinned-"));
const origin = "https://192.168.1.20:8443";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });
const { createApp } = await import("./app.ts");
const { load, update, createSession } = await import("./store.ts");
const { pinOf, setServerPin, spkiOf } = await import("./pairing-pin.ts");
const { decodeCode, enrollId, enrollProof } = await import("./pairing-code.ts");
const { redeem } = await import("./pair-for-tests.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const ws = base.replace("http:", "ws:");
update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
const owner = "__Host-remote_session=" + createSession(load().revision);
update(d => { for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });
const PIN = createHash("sha256").update("server key").digest("base64url");

after(() => {
  setServerPin(null);
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

// Requests come from the test, not through the configured origin: same-origin checks read the Origin header.
const issue = async () => {
  const response = await fetch(base + "/api/devices/codes", { method: "POST", headers: { origin, cookie: owner, "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 201);
  return await response.json() as { code: string; expiresIn: number; pinned: boolean; link: string };
};

test("the pin is the SHA-256 of the certificate's SubjectPublicKeyInfo", () => {
  // The fixtures are kept as DER (the repository ignores *.pem); pinOf takes PEM as Remote Server stores it.
  for (const name of ["pinned-ec.der", "pinned-rsa.der"]) {
    const pem = new X509Certificate(readFileSync(new URL("../../desktop/tests/fixtures/" + name, import.meta.url))).toString();
    const cert = new X509Certificate(pem);
    const exported = cert.publicKey.export({ type: "spki", format: "der" });
    assert.deepEqual(spkiOf(cert.raw), exported, name);
    assert.equal(pinOf(pem), createHash("sha256").update(exported).digest("base64url"));
    assert.match(pinOf(cert.raw), /^[A-Za-z0-9_-]{43}$/);
  }
  assert.throws(() => setServerPin("not a pin"));
});

test("without its own certificate the code carries no pin", async () => {
  setServerPin(null);
  const setup = await issue();
  assert.equal(setup.pinned, false);
  assert.equal(decodeCode(setup.code)?.pin, undefined);
});

test("with its own certificate the code carries the pin, and a host that saw that key pairs and checks the proof", async () => {
  setServerPin(PIN);
  const setup = await issue();
  assert.equal(setup.pinned, true);
  const parts = decodeCode(setup.code)!;
  assert.deepEqual([parts.origin, parts.pin], [origin, PIN]);
  assert.equal(setup.link, "remote-host://pair?k=" + setup.code);
  assert.ok(!JSON.stringify(load()).includes(parts.secret.toString("base64url")), "the secret isn't saved");
  const enrolled = await redeem(ws, setup.code, { name: "Pinned PC", type: "laptop" });
  const device = load().devices.find(d => d.id === enrolled.deviceId);
  assert.deepEqual([device?.name, device?.type], ["Pinned PC", "laptop"]);
  assert.ok(device?.credentialHash && !JSON.stringify(load()).includes(enrolled.credential));
  await assert.rejects(redeem(ws, setup.code), { code: 4003 }, "single use");
});

test("a host behind a man in the middle saw another key: refused, and the code still works for the real host", async () => {
  setServerPin(PIN);
  const { code } = await issue();
  const parts = decodeCode(code)!;
  await assert.rejects(redeem(ws, code, { pin: "mitm".padEnd(43, "M") }), { code: 4003 });
  // The proof names the key and the origin: a relay can't turn one server's proof into another's.
  assert.notEqual(enrollProof(parts.secret, "n", origin, PIN), enrollProof(parts.secret, "n", origin, "other".padEnd(43, "x")));
  assert.notEqual(enrollId(parts.secret, "n", origin, PIN), enrollId(parts.secret, "n", "https://192.168.1.21:8443", PIN));
  const real = await redeem(ws, code);
  assert.match(real.deviceId, /^[a-f0-9]{32}$/);
});

test("a code issued under one certificate doesn't pair once the server presents another", async () => {
  setServerPin(PIN);
  const { code } = await issue();
  setServerPin(createHash("sha256").update("new key").digest("base64url"));
  await assert.rejects(redeem(ws, code), { code: 4003 });
});
