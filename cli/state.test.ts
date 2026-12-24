import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LOCK_STALE_MS } from "../dashboard/server/data-dir.ts";
import { crashOf, serverState, stateOf, STATUS_STALE_MS } from "./lifecycle.ts";

const fixture = JSON.parse(readFileSync(new URL("./tests/server-state.json", import.meta.url), "utf8"));

function contents(value: unknown) {
  try {
    return JSON.parse(typeof value === "string" ? value : JSON.stringify(value));
  } catch {
    return null;
  }
}

test("server state uses the shared time limits", () => {
  assert.equal(LOCK_STALE_MS, fixture.lockStaleMs);
  assert.equal(STATUS_STALE_MS, fixture.statusStaleMs);
});

for (const row of fixture.cases) {
  test("server state: " + row.name, () => {
    const f = { ...fixture.defaults, ...row };
    const holder = contents(f.lock);
    const report = contents(f.report);
    const lock = holder && { holder, modified: f.lockTime };
    const result = stateOf({ lock, report, now: f.now, host: f.host, living: f.living });
    assert.equal(result.state, f.state);
    assert.equal(result.pid, f.state === "stopped" ? null : holder.pid);
    assert.deepEqual(result.status, f.state === "running" ? report : null);
    if (f.exit) assert.equal(crashOf(f.exit, report, 0, () => false), null);
  });
}

test("a forced stop is intentional even before the exit record is written", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remote-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pid = 2147483647;
  const write = (file: string, body: object) => writeFileSync(join(dir, file), JSON.stringify(body));
  write("dashboard.lock", { pid, host: hostname(), nonce: "current" });
  write("server-status.json", { pid, updatedAt: new Date().toISOString() });
  write("dashboard.stop", { pid, nonce: "old" });
  assert.equal(serverState(dir).crashed, true);
  write("dashboard.stop", { pid, nonce: "current" });
  assert.equal(serverState(dir).crashed, false);
});
