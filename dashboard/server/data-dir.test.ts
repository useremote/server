// The data folder guard: schema refuse-newer, backups before migrating, and one server per folder.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  ACTIVITY_SCHEMA, AUTH_SCHEMA, BACKUP_DAYS, BACKUPS, DataError, LOCK_STALE_MS, LockHeld, activityFile, checkActivitySchema, lockDataDir,
  prepareAuthFile, prepareDataDir, pruneBackups,
} from "./data-dir.ts";

const folder = () => mkdtempSync(join(tmpdir(), "remote-data-"));

test("a file from a newer dashboard is refused and left alone", () => {
  const dir = folder();
  try {
    const file = join(dir, "auth.json");
    const body = JSON.stringify({ schema: AUTH_SCHEMA + 1, owner: null });
    writeFileSync(file, body);
    assert.throws(() => prepareAuthFile(file), (e) => e instanceof DataError && /newer Remote dashboard/.test(e.message));
    assert.equal(readFileSync(file, "utf8"), body);
    assert.deepEqual(readdirSync(dir), ["auth.json"], "no backup, no rewrite");
    writeFileSync(file, "{not json");
    assert.throws(() => prepareAuthFile(file), DataError);
    writeFileSync(file, JSON.stringify({ schema: "1" }));
    assert.throws(() => prepareAuthFile(file), DataError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an older file is backed up before it is migrated, and a current one is left as it is", () => {
  const dir = folder();
  try {
    const file = join(dir, "auth.json");
    assert.equal(prepareAuthFile(file), "", "no file: nothing to do");
    const old = JSON.stringify({ owner: { id: "o", name: "Owner", username: "" }, devices: [] });
    writeFileSync(file, old);
    const backup = prepareAuthFile(file, new Date("2026-12-15T10:00:00Z"));
    assert.match(backup, /auth\.json\.backup-0-2026-12-15T10-00-00-000Z$/);
    assert.equal(readFileSync(backup, "utf8"), old, "the backup is the file as it was");
    const migrated = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(migrated.schema, AUTH_SCHEMA);
    assert.equal(migrated.owner.name, "Owner", "nothing else changes");
    assert.equal(prepareAuthFile(file), "", "already current");
    assert.equal(readdirSync(dir).filter((f) => f.includes(".backup-")).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the newest backups are kept", () => {
  const dir = folder();
  try {
    const file = join(dir, "auth.json");
    writeFileSync(file, "{}");
    const names = ["0-2026-01-01", "0-2026-03-01", "0-2026-02-01", "1-2025-01-01", "0-2026-04-01", "0-2026-05-01", "0-2026-06-01"];
    for (const n of names) writeFileSync(`${file}.backup-${n}`, n);
    pruneBackups(file);
    const left = readdirSync(dir).filter((f) => f.includes(".backup-")).map((f) => f.slice("auth.json.backup-".length)).sort();
    assert.equal(left.length, BACKUPS);
    assert.deepEqual(left, ["0-2026-03-01", "0-2026-04-01", "0-2026-05-01", "0-2026-06-01", "1-2025-01-01"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one dashboard per data folder: a live holder refuses, a stale lock is taken over", async () => {
  const dir = folder();
  const lock = join(dir, "dashboard.lock");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const release = lockDataDir(dir);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
    release();
    assert.equal(existsSync(lock), false, "released");

    // Another live process holds it.
    writeFileSync(lock, JSON.stringify({ pid: child.pid, host: hostname(), nonce: "theirs" }));
    assert.throws(() => lockDataDir(dir), (e) => e instanceof DataError && /Another Remote dashboard/.test(e.message));
    // That process has gone: the lock is stale and taken over.
    const gone = lockDataDir(dir, () => false);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
    gone();

    // A lock from another computer is never taken over.
    writeFileSync(lock, JSON.stringify({ pid: 1, host: "elsewhere.invalid" }));
    assert.throws(() => lockDataDir(dir, () => false), DataError);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Sets a file's modification time `ms` in the past, as a lock nobody has touched for that long. */
const age = (path: string, ms: number) => {
  const then = new Date(Date.now() - ms);
  utimesSync(path, then, then);
};

test("a lock whose heartbeat stopped is taken over even when its process id now belongs to a live process (L-1)", () => {
  const dir = folder();
  const lock = join(dir, "dashboard.lock");
  try {
    // The recorded pid is alive (this test's own parent), but nobody has touched the lock for longer than LOCK_STALE_MS.
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, host: hostname(), nonce: "old" }));
    assert.throws(() => lockDataDir(dir, () => true), LockHeld, "fresh and alive: held");
    age(lock, LOCK_STALE_MS + 5000);
    const release = lockDataDir(dir, () => true);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a half-written lock is held until it goes stale; another computer's lock never is, and says how to recover (L-1)", () => {
  const dir = folder();
  const lock = join(dir, "dashboard.lock");
  try {
    writeFileSync(lock, "{\"pid\": 12");
    assert.throws(() => lockDataDir(dir, () => false), (e) => e instanceof LockHeld && /starting/.test(e.message));
    age(lock, LOCK_STALE_MS + 5000);
    lockDataDir(dir, () => false)();

    writeFileSync(lock, JSON.stringify({ pid: 1, host: "elsewhere.invalid", nonce: "x" }));
    age(lock, 7 * 86400_000);
    assert.throws(() => lockDataDir(dir, () => false), (e) =>
      e instanceof LockHeld && e.message.includes("elsewhere.invalid") && e.message.includes(`delete ${lock} by hand`));
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).host, "elsewhere.invalid", "left as it was");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("releasing never removes a lock another process has since taken (L-1)", () => {
  const dir = folder();
  const lock = join(dir, "dashboard.lock");
  try {
    const release = lockDataDir(dir);
    const theirs = JSON.stringify({ pid: process.pid, host: hostname(), nonce: "someone-else" });
    writeFileSync(lock, theirs);
    release();
    assert.equal(readFileSync(lock, "utf8"), theirs);
    assert.deepEqual(readdirSync(dir), ["dashboard.lock"], "no takeover or temporary files left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two dashboards starting together: exactly one holds the folder, with and without a stale lock (L-1)", async () => {
  const dir = folder();
  const lock = join(dir, "dashboard.lock");
  const module = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "data-dir.ts")).href;
  // Each child waits for the same moment, then tries to take the folder and holds it for a while if it won.
  const code = `
    const { lockDataDir } = await import(process.argv[1]);
    const go = Number(process.argv[3]);
    while (Date.now() < go) {}
    try { lockDataDir(process.argv[2]); console.log("won"); setTimeout(() => {}, 1000); }
    catch (e) { console.log("lost " + e.constructor.name + (e.code ? " " + e.code + " " + e.syscall : "")); }`;
  const run = async () => {
    const go = String(Date.now() + 1200);
    const children = [0, 1, 2].map(() => spawn(process.execPath, ["--input-type=module", "-e", code, module, dir, go], { stdio: ["ignore", "pipe", "inherit"] }));
    return Promise.all(children.map(async (child) => {
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      await once(child, "exit");
      return out.trim();
    }));
  };
  try {
    for (let round = 0; round < 4; round++) {
      if (round % 2 === 0) {
        // Left by a crashed dashboard whose pid is now someone else's: stale by its heartbeat.
        writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), nonce: "crashed" }));
        age(lock, LOCK_STALE_MS + 5000);
      }
      const results = await run();
      assert.equal(results.filter((r) => r === "won").length, 1, `round ${round}: ${results.join(", ")}`);
      assert.equal(results.filter((r) => r === "lost LockHeld").length, 2, `round ${round}: ${results.join(", ")}`);
      assert.equal(existsSync(lock), false, "the winner let it go when it exited");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backups are owner-only, kept at most BACKUP_DAYS days, and pruned at every start (L-3)", () => {
  const dir = folder();
  try {
    const file = join(dir, "auth.json");
    writeFileSync(file, JSON.stringify({ owner: null }));
    const backup = prepareAuthFile(file);
    if (process.platform !== "win32") assert.equal(statSync(backup).mode & 0o777, 0o600);
    writeFileSync(`${file}.backup-0-2026-01-01`, "{}");
    age(`${file}.backup-0-2026-01-01`, (BACKUP_DAYS + 1) * 86400_000);
    writeFileSync(`${file}.backup-0-2026-11-30`, "{}");
    age(`${file}.backup-0-2026-11-30`, (BACKUP_DAYS - 1) * 86400_000);
    // A start with nothing to migrate still prunes.
    prepareDataDir(file)();
    const left = readdirSync(dir).filter((f) => f.includes(".backup-")).sort();
    assert.deepEqual(left, ["auth.json.backup-0-2026-11-30", backup.slice(dir.length + 1)].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an activity journal from a newer dashboard is refused at startup and left alone (I-4)", () => {
  const dir = folder();
  try {
    const file = join(dir, "auth.json");
    const journal = activityFile(file);
    checkActivitySchema(journal); // none yet: fine
    const db = new DatabaseSync(journal);
    db.exec(`CREATE TABLE activity (id TEXT); PRAGMA user_version = ${ACTIVITY_SCHEMA + 1}`);
    db.close();
    assert.throws(() => checkActivitySchema(journal), (e) => e instanceof DataError && /newer Remote dashboard/.test(e.message));
    assert.throws(() => prepareDataDir(file), DataError);
    assert.equal(existsSync(join(dir, "dashboard.lock")), false, "a refused start lets the folder go");
    const again = new DatabaseSync(journal, { readOnly: true });
    assert.equal((again.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, ACTIVITY_SCHEMA + 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the reset command refuses newer data, with or without a running dashboard, and still resets beside one (I-4)", () => {
  const dir = folder();
  const reset = join(dirname(fileURLToPath(import.meta.url)), "reset.ts");
  const file = join(dir, "auth.json");
  const run = () => spawnSync(process.execPath, [reset, "--yes"], { env: { ...process.env, REMOTE_AUTH_FILE: file }, encoding: "utf8" });
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const newer = JSON.stringify({ schema: AUTH_SCHEMA + 1, owner: { id: "o", name: "Owner", username: "" } });
    writeFileSync(file, newer);
    let result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /newer Remote dashboard/);
    assert.equal(readFileSync(file, "utf8"), newer);
    assert.equal(existsSync(join(dir, "dashboard.lock")), false);

    // A dashboard runs on the folder: still refused.
    writeFileSync(join(dir, "dashboard.lock"), JSON.stringify({ pid: child.pid, host: hostname(), nonce: "server" }));
    result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.equal(readFileSync(file, "utf8"), newer);

    // A current file beside a running dashboard: the reset goes ahead, as documented.
    writeFileSync(file, JSON.stringify({ schema: AUTH_SCHEMA, owner: { id: "o", name: "Owner", username: "" }, revision: "r" }));
    result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).owner, null);
    assert.equal(JSON.parse(readFileSync(join(dir, "dashboard.lock"), "utf8")).nonce, "server", "the server's lock is left alone");
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema 1 is backed up before the migration to the current schema", () => {
  const dir = folder();
  try {
    const file = join(dir, "auth.json");
    const before = JSON.stringify({ schema: 1, owner: { id: "o", name: "O", email: "o@example.test" }, devices: [{ id: "pc", name: "PC", type: "laptop", settings: {} }],
      members: [{ email: "a@example.test", name: "A", createdAt: "x" }], grants: [{ id: "existing", email: "a@example.test", deviceId: "pc", access: "user", accepted: true, expiresAt: null, inviteUntil: 0 }] });
    writeFileSync(file, before);
    const backup = prepareAuthFile(file);
    assert.equal(readFileSync(backup, "utf8"), before);
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(after.schema, AUTH_SCHEMA);
    assert.deepEqual(after.grants.map((g: { id: string }) => g.id), ["existing"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
