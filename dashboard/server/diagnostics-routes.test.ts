// The owner's /api/diagnostics: who may read it, and which repairs the dashboard may run.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-diag-routes-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_AUTH_FILE: join(dir, "auth.json") });
const { createApp } = await import("./app.ts");
const { update } = await import("./store.ts");
const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (path: string, cookie: string, method = "GET", body?: object) =>
  fetch(base + path, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
const setup = await call("/api/auth/setup/password", "", "POST", { name: "Owner", username: "owner", password: "temporary test password" });
assert.equal(setup.status, 200);
const owner = setup.headers.getSetCookie()[0]!.split(";")[0]!;
const stale = () => update((d) => { for (const s of Object.values(d.sessions)) delete s.verifiedAt; });
const fresh = () => update((d) => { for (const s of Object.values(d.sessions)) s.verifiedAt = Date.now(); });

test("only a signed-in owner reads diagnostics", async () => {
  assert.equal((await call("/api/diagnostics", "")).status, 401);
  const res = await call("/api/diagnostics", owner);
  assert.equal(res.status, 200);
  const body = await res.json() as { checks: { id: string; status: string }[] };
  const ids = body.checks.map((c) => c.id);
  assert.ok(ids.includes("owner") && ids.includes("database") && ids.includes("certificate"));
  assert.ok(!ids.includes("process"), "the CLI-only checks are left out");
  assert.equal(body.checks.find((c) => c.id === "owner")!.status, "pass");
});

test("repairs need a recent confirmation and only safe fixes run", async () => {
  stale();
  const refused = await call("/api/diagnostics/fix", owner, "POST", { id: "create-backup" });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { reverify?: boolean }).reverify, true);
  fresh();
  for (const id of ["allow-firewall", "use-current-address", "reset-settings", "start-server", "nope"]) {
    assert.equal((await call("/api/diagnostics/fix", owner, "POST", { id })).status, 400, id);
  }
  const ok = await call("/api/diagnostics/fix", owner, "POST", { id: "create-backup" });
  assert.equal(ok.status, 200);
  assert.match((await ok.json() as { message: string }).message, /Backup remote-\d{8}-\d{6}-manual created/);
  assert.ok(existsSync(join(dir, "backups")) && readdirSync(join(dir, "backups")).some((f) => f.endsWith(".rsbak")));
  // Same-origin rule applies as everywhere.
  const foreign = await fetch(base + "/api/diagnostics/fix", { method: "POST", headers: { origin: "http://evil.example", cookie: owner, "content-type": "application/json" }, body: "{}" });
  assert.equal(foreign.status, 403);
});
