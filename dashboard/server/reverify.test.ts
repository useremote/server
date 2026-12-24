import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const dir = mkdtempSync(join(tmpdir(), "remote-reverify-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_ORIGIN: origin });
const { createApp } = await import("./app.ts");
const { createSession, hashToken, load, update } = await import("./store.ts");
const { codeAt, newSecret } = await import("./totp.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const localFetch = globalThis.fetch;
const username = "owner";
const password = "temporary test password";

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function request(path: string, cookie: string, body?: object, method = body ? "POST" : "GET") {
  return localFetch(base + path, { method, redirect: "manual", headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
}
function cookie(res: Response, index = 0) {
  return res.headers.getSetCookie()[index]!.split(";")[0]!;
}
const session = cookie(await request("/api/auth/setup/password", "", { name: "Owner", username, password }));
const other = "__Host-remote_session=" + createSession(load().revision);
const key = hashToken(session.split("=")[1]!);
const stale = () => update(d => { for (const s of Object.values(d.sessions)) delete s.verifiedAt; });
const post = (path: string, body = {}, cookies = session) => request("/api/auth/reverify/" + path, cookies, body);

test("password plus an unused authenticator code refreshes only the current session and logs the result", async () => {
  const before = load().sessions[key]!;
  assert.equal(before.createdAt, before.verifiedAt);
  const secret = newSecret();
  update(d => { d.totp = { secret, enabledAt: new Date().toISOString(), lastStep: -1 }; });
  stale();
  assert.equal((await request("/api/totp", session, {}, "DELETE")).status, 403, "a stale session cannot remove the second factor");
  assert.equal((await post("password", { password: "wrong" })).status, 401);
  assert.equal((await post("password", { password })).status, 401);
  assert.equal(load().sessions[key]!.verifiedAt, undefined);
  const code = codeAt(secret, Math.floor(Date.now() / 30_000));
  const verified = await post("password", { password, code });
  assert.equal(verified.status, 204);
  assert.equal(verified.headers.has("set-cookie"), false);
  const now = load().sessions[key]!;
  assert.ok(now.verifiedAt);
  assert.equal(now.expiresAt, before.expiresAt);
  assert.equal((await post("password", { password, code }, other)).status, 401);
  assert.deepEqual(Object.keys(load().sessions).filter(k => load().sessions[k]!.verifiedAt), [key]);
  const { events } = await (await request("/api/dashboard", session)).json() as { events: { kind: string; text: string }[] };
  for (const text of ["Owner re-verified", "Password re-verification failed"])
    assert.ok(events.some(e => e.kind === "security" && e.text === text));
  assert.ok(!JSON.stringify(events).includes(password));
});

test("a valid passkey assertion is single use and bound to its session and purpose", async () => {
  stale();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(new Map<number, number | Buffer>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, "base64url")], [-3, Buffer.from(y!, "base64url")],
  ]));
  const id = randomBytes(32).toString("base64url");
  update(d => { d.passkeys.push({ id, publicKey: Buffer.from(cose).toString("base64url"), counter: 0, kind: "key", name: "Test", createdAt: new Date().toISOString() }); });
  const hash = (data: string | Buffer) => createHash("sha256").update(data).digest();
  async function assertion() {
    const options = await post("options");
    const { challenge } = await options.json() as { challenge: string };
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", origin, challenge }));
    const auth = Buffer.concat([hash("localhost"), Buffer.from([5, 0, 0, 0, 1])]);
    const signature = sign("sha256", Buffer.concat([auth, hash(client)]), privateKey);
    const response = { clientDataJSON: client.toString("base64url"), authenticatorData: auth.toString("base64url"), signature: signature.toString("base64url") };
    return { ceremony: "; " + cookie(options), body: { id, rawId: id, type: "public-key", response, clientExtensionResults: {} } };
  }
  const a = await assertion();
  assert.equal((await post("verify", a.body, other + a.ceremony)).status, 403);
  assert.equal((await post("verify", a.body, session + a.ceremony)).status, 400);
  const b = await assertion();
  assert.equal((await request("/api/auth/login/verify", session + b.ceremony, b.body)).status, 400);
  assert.ok(Object.values(load().sessions).every(s => !s.verifiedAt));
  const c = await assertion();
  assert.equal((await post("verify", c.body, session + c.ceremony)).status, 204);
  assert.equal((await post("verify", c.body, session + c.ceremony)).status, 400);
  assert.equal(load().passkeys[0]!.counter, 1);
  assert.ok(load().sessions[key]!.verifiedAt);
});

test("wrong passwords share the sign-in rate limit", async t => {
  stale();
  const later = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => later);
  for (let i = 0; i < 10; i++) assert.equal((await post("password", { password: "wrong" })).status, 401);
  assert.equal((await post("password", { password })).status, 429);
  assert.equal((await request("/api/auth/login/password", "", { username, password })).status, 429);
  assert.equal(load().sessions[key]!.verifiedAt, undefined);
});
