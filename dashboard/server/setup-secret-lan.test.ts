// A dashboard other computers can reach, with no Owner yet: a peer on the network can't create the Owner without the
// setup code. The server listens on this computer's LAN address and the requests come from that address, as another
// computer's would (not loopback).
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { primaryLanAddress } from "./server-config.ts";

const lan = primaryLanAddress();
const dir = mkdtempSync(join(tmpdir(), "remote-setup-lan-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_HOST: lan ?? "0.0.0.0", REMOTE_TRUST_PROXY: "0" });
const { createApp } = await import("./app.ts");
const { load } = await import("./store.ts");
const { ensureSetupSecret, setupSecretPath } = await import("./setup-secret.ts");
const server = lan ? createApp().listen(0, lan) : null;
if (server) await once(server, "listening");
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (path: string, method = "GET", body?: object) => {
  const port = (server!.address() as { port: number }).port;
  return fetch(`http://${lan}:${port}${path}`, { method, headers: { origin, "content-type": "application/json" }, body: body && JSON.stringify(body) });
};

test("a LAN peer is refused without the setup code, and the code works once", { skip: lan ? false : "no LAN address on this computer" }, async () => {
  const session = (await (await call("/api/auth/session")).json()) as { setupNeeded: boolean; setupCodeNeeded: boolean };
  assert.deepEqual([session.setupNeeded, session.setupCodeNeeded], [true, true]);
  const owner = { name: "Owner", username: "owner", password: "temporary test password" };

  const none = await call("/api/auth/setup/password", "POST", owner);
  assert.equal(none.status, 403);
  assert.equal(((await none.json()) as { setupCodeNeeded?: boolean }).setupCodeNeeded, true);
  assert.equal((await call("/api/auth/setup/options", "POST", { name: "Owner", username: "owner" })).status, 403, "passkey setup too");
  assert.equal((await call("/api/auth/setup/password", "POST", { ...owner, setupCode: "0000-0000-0000-0000-0000-0000-0000-0000" })).status, 403);
  assert.ok(!load().owner, "still no Owner");

  const code = ensureSetupSecret(dir);
  const ok = await call("/api/auth/setup/password", "POST", { ...owner, setupCode: code });
  assert.equal(ok.status, 200);
  assert.ok(load().owner);
  assert.ok(!existsSync(setupSecretPath(dir)), "the code is deleted once the Owner exists");
  assert.equal((await call("/api/auth/setup/password", "POST", { ...owner, username: "other", setupCode: code })).status, 409);
  assert.equal(((await (await call("/api/auth/session")).json()) as { setupCodeNeeded: boolean }).setupCodeNeeded, false);
});
