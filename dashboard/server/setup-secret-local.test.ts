// This computer only (local mode): the person at this computer creates the Owner without a code, but a request that
// was forwarded, even "from" loopback, needs it.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-setup-local-"));
const origin = "http://localhost:5173";
for (const k of ["REMOTE_HOST", "REMOTE_TRUST_PROXY"]) delete process.env[k];
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });
const { createApp } = await import("./app.ts");
const { load } = await import("./store.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const call = (path: string, body?: object, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: body ? "POST" : "GET", headers: { origin, "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });

test("from this computer in local mode no code is needed; a forwarded request still needs one", async () => {
  assert.equal(((await (await call("/api/auth/session")).json()) as { setupCodeNeeded: boolean }).setupCodeNeeded, false);
  const owner = { name: "Owner", username: "owner", password: "temporary test password" };
  assert.equal((await call("/api/auth/setup/password", owner, { "x-forwarded-for": "127.0.0.1" })).status, 403);
  assert.equal((await call("/api/auth/setup/password", owner, { forwarded: "for=127.0.0.1" })).status, 403);
  assert.ok(!load().owner);
  assert.equal((await call("/api/auth/setup/password", owner)).status, 200);
  assert.ok(load().owner);
});
