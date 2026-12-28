import { test } from "node:test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { backupDue, BackupError, createBackup, deleteBackup, exportBackup, LIMITS, listBackups, MAGIC, MAX_ARCHIVE_BYTES, MAX_CONTENT_BYTES, pack, pruneBackups, readArchiveFile, restoreArchive, unpack } from "./backup.ts";
import { holdMaintenance, maintenanceHolder, MaintenanceError, MAINTENANCE_LOCK } from "./maintenance.ts";
import { ensureCertificate } from "./tls.ts";

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "remote-backup-"));
  const auth = join(dir, "auth.json");
  writeFileSync(auth, JSON.stringify({ schema: 4, owner: { id: "o1", name: "Sam" }, devices: [] }));
  const db = new DatabaseSync(auth + ".activity.sqlite");
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE activity (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO activity (text) VALUES ('first')");
  db.close();
  writeFileSync(join(dir, "server.json"), JSON.stringify({ mode: "lan", port: 8443 }));
  ensureCertificate(dir);
  return { dir, auth };
}

const rows = (auth: string) => {
  const db = new DatabaseSync(auth + ".activity.sqlite", { readOnly: true });
  try { return (db.prepare("SELECT text FROM activity ORDER BY id").all() as { text: string }[]).map((r) => r.text); } finally { db.close(); }
};

test("backup and restore round trip: account data, database, settings and certificate", () => {
  const { dir, auth } = folder();
  const before = { auth: readFileSync(auth, "utf8"), settings: readFileSync(join(dir, "server.json"), "utf8"), key: readFileSync(join(dir, "tls", "server.key"), "utf8") };
  // The database is copied consistently while a writer holds it open.
  const writer = new DatabaseSync(auth + ".activity.sqlite");
  writer.exec("INSERT INTO activity (text) VALUES ('second')");
  const b = createBackup(auth, "manual", "1.2.3", new Date(2026, 11, 18, 9, 30, 0));
  writer.close();
  assert.equal(b.id, "remote-20261218-093000-manual");
  if (process.platform !== "win32") assert.equal(statSync(b.file).mode & 0o777, 0o600);
  const { header, files } = unpack(readFileSync(b.file));
  assert.deepEqual(header.files.map((f) => f.name).sort(), ["activity.sqlite", "auth.json", "server.json", "tls/server.crt", "tls/server.key"]);
  assert.equal(header.version, "1.2.3");
  assert.ok(files.get("tls/server.key")!.toString().includes("PRIVATE KEY"));

  // Change everything, then restore.
  writeFileSync(auth, JSON.stringify({ schema: 4, owner: { id: "o2", name: "Other" } }));
  const db = new DatabaseSync(auth + ".activity.sqlite");
  db.exec("DELETE FROM activity; INSERT INTO activity (text) VALUES ('changed')");
  db.close();
  writeFileSync(join(dir, "server.json"), JSON.stringify({ mode: "local" }));
  writeFileSync(join(dir, "tls", "server.key"), "nope");
  restoreArchive(auth, readFileSync(b.file));
  assert.equal(readFileSync(auth, "utf8"), before.auth);
  assert.equal(readFileSync(join(dir, "server.json"), "utf8"), before.settings);
  assert.equal(readFileSync(join(dir, "tls", "server.key"), "utf8"), before.key);
  assert.deepEqual(rows(auth), ["first", "second"]);
  assert.ok(!existsSync(auth + ".activity.sqlite-wal") || statSync(auth + ".activity.sqlite-wal").size === 0);
});

test("list, export, prune and the daily schedule", () => {
  const { dir, auth } = folder();
  const now = Date.now();
  const old = createBackup(auth, "automatic", "1", new Date(now - 20 * 86400_000));
  const recent = createBackup(auth, "automatic", "1", new Date(now - 86400_000));
  const manual = createBackup(auth, "manual", "1", new Date(now - 40 * 86400_000));
  assert.deepEqual(listBackups(auth).map((b) => b.id), [recent.id, old.id, manual.id]);
  assert.deepEqual(pruneBackups(auth, 14, now), [old.id]);
  assert.deepEqual(listBackups(auth).map((b) => b.id), [recent.id, manual.id], "manual backups stay");
  const out = join(dir, "copy.rsbak");
  exportBackup(auth, recent.id, out);
  assert.deepEqual(readFileSync(out), readFileSync(recent.file));
  assert.throws(() => exportBackup(auth, recent.id, out), /already exists/);
  assert.throws(() => exportBackup(auth, "remote-nope", join(dir, "x.rsbak")), /No backup/);
  const at = new Date(2030, 0, 2, 4, 0, 0);
  assert.equal(backupDue(auth, { daily: true, hour: 3 }, at), true);
  assert.equal(backupDue(auth, { daily: true, hour: 5 }, at), true, "a missed day is due even before today's time");
  assert.equal(backupDue(auth, { daily: false, hour: 3 }, at), false);
  createBackup(auth, "automatic", "1", new Date(2030, 0, 2, 3, 0, 5));
  assert.equal(backupDue(auth, { daily: true, hour: 3 }, at), false, "one a day");
});

test("a first scheduled run survives restart and older automatic backups are kept until replaced", () => {
  const { auth } = folder();
  const schedule = { daily: true, hour: 5, minute: 25, every: 2, unit: "weeks" } as const;
  assert.equal(backupDue(auth, schedule, new Date(2030, 0, 1, 5, 24)), false);
  const restarted = new Date(2030, 1, 12, 1, 0);
  assert.equal(backupDue(auth, schedule, restarted), true, "run once after missing the first due day");
  const latest = createBackup(auth, "automatic", "1", restarted);
  createBackup(auth, "manual", "1", new Date(2030, 1, 14, 5, 25));
  assert.deepEqual(pruneBackups(auth, 1, new Date(2030, 1, 25, 3).getTime()), [], "keep the newest automatic backup");
  assert.equal(backupDue(auth, schedule, new Date(2030, 1, 26, 5, 24)), false);
  assert.equal(backupDue(auth, schedule, new Date(2030, 1, 26, 5, 25)), true, "manual backups don't move the next run");
  deleteBackup(auth, latest.id);
  assert.equal(backupDue(auth, schedule, new Date(2030, 1, 26, 5, 24)), false, "deleting a listed backup doesn't move the schedule");
});

test("calendar schedules follow DST and hourly intervals use elapsed time", () => {
  const previous = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const { auth } = folder();
    const calendar = { daily: true, hour: 2, minute: 30 };
    createBackup(auth, "automatic", "1", new Date("2026-03-07T02:30:00-05:00"));
    assert.equal(backupDue(auth, calendar, new Date("2026-03-08T03:29:00-04:00")), false);
    assert.equal(backupDue(auth, calendar, new Date("2026-03-08T03:30:00-04:00")), true);
    const beforeFall = new Date("2026-11-01T01:30:00-04:00");
    createBackup(auth, "automatic", "1", beforeFall);
    const afterFall = new Date("2026-11-01T01:30:00-05:00");
    assert.equal(backupDue(auth, { daily: true, hour: 1, minute: 30 }, afterFall), false, "the repeated hour doesn't trigger a second calendar backup");
    assert.equal(backupDue(auth, { daily: true, hour: 1, unit: "hours" }, afterFall), true);
    process.env.TZ = "America/Los_Angeles";
    assert.equal(backupDue(auth, { daily: true, hour: 1, unit: "hours" }, afterFall), true, "elapsed time survives a time zone change");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("delete accepts only a listed regular file's id", () => {
  const { dir, auth } = folder();
  const backup = createBackup(auth, "manual", "1");
  for (const bad of [backup.file, `../${backup.id}`, `${backup.id}.rsbak`, "remote-20000101-000000-manual"]) {
    assert.throws(() => deleteBackup(auth, bad), BackupError);
  }
  assert.ok(existsSync(backup.file));
  const outside = join(dir, "elsewhere");
  mkdirSync(outside);
  const linked = join(dir, "backups", "remote-20000101-000000-manual.rsbak");
  symlinkSync(outside, linked, "junction");
  assert.throws(() => deleteBackup(auth, "remote-20000101-000000-manual"), BackupError);
  assert.ok(existsSync(outside));
  assert.equal(deleteBackup(auth, backup.id).id, backup.id);
  assert.deepEqual(listBackups(auth), []);
});

test("restore refuses damaged, foreign, newer or crafted archives before writing anything", () => {
  const { auth } = folder();
  const good = pack(auth, "manual", "1");
  assert.throws(() => unpack(Buffer.from("hello")), BackupError);
  const raw = gunzipSync(good);
  const flipped = Buffer.from(raw);
  flipped[flipped.length - 10]! ^= 0xff;
  assert.throws(() => unpack(gzipSync(flipped)), /checksum|damaged/);
  assert.throws(() => unpack(gzipSync(raw.subarray(0, raw.length - 5))), /cut short/);
  const craft = (files: { name: string; body: Buffer }[], auth = true, authBody = '{"schema":4}') => {
    const all = auth ? [{ name: "auth.json", body: Buffer.from(authBody) }, ...files] : files;
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const header = Buffer.from(JSON.stringify({ format: 1, createdAt: new Date().toISOString(), kind: "manual", version: "1",
      files: all.map((f) => ({ name: f.name, size: f.body.length, sha256: createHash("sha256").update(f.body).digest("hex") })) }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(header.length);
    return gzipSync(Buffer.concat([MAGIC, len, header, ...all.map((f) => f.body)]));
  };
  assert.throws(() => unpack(craft([{ name: "../../evil.txt", body: Buffer.from("x") }])), /shouldn't/);
  assert.throws(() => unpack(craft([{ name: "C:\\evil", body: Buffer.from("x") }])), /shouldn't/);
  assert.throws(() => unpack(craft([], false)), /no auth.json/);
  assert.ok(unpack(craft([])));
  assert.throws(() => unpack(craft([], true, '{"schema":9}')), /newer Remote/);
  const before = readFileSync(auth, "utf8");
  assert.throws(() => restoreArchive(auth, craft([{ name: "../x", body: Buffer.from("x") }])));
  assert.equal(readFileSync(auth, "utf8"), before);
  mkdirSync(join(auth, "..", "unused"), { recursive: true });
});

test("archives are size-capped: a gzip bomb and an oversized entry are refused without unpacking them whole", () => {
  assert.ok(MAX_CONTENT_BYTES <= 512 * 1024 * 1024 + 2 * 1024 * 1024, "about 512 MiB in all");
  // 600 MiB of zeros compresses to well under a MiB.
  const bomb = gzipSync(Buffer.alloc(MAX_CONTENT_BYTES + 1024 * 1024), { level: 9 });
  assert.ok(bomb.length < 2 * 1024 * 1024);
  assert.throws(() => unpack(bomb), /more than any Remote Server backup can hold/);
  assert.throws(() => unpack(Buffer.alloc(MAX_ARCHIVE_BYTES + 1)), /larger than any Remote Server backup/);
  // An entry over its own limit, even though the whole archive is small enough.
  const big = Buffer.alloc(LIMITS["server.json"]! + 1, 0x20);
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const files = [{ name: "auth.json", body: Buffer.from('{"schema":4}') }, { name: "server.json", body: big }];
  const header = Buffer.from(JSON.stringify({ format: 1, createdAt: new Date().toISOString(), kind: "manual", version: "1",
    files: files.map((f) => ({ name: f.name, size: f.body.length, sha256: createHash("sha256").update(f.body).digest("hex") })) }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  assert.throws(() => unpack(gzipSync(Buffer.concat([MAGIC, len, header, ...files.map((f) => f.body)]))), /larger than Remote allows/);
});

test("a failed restore puts every file back as it was, sidecars included, and leaves no temporary files", () => {
  const { dir, auth } = folder();
  const b = createBackup(auth, "manual", "1");
  writeFileSync(auth, JSON.stringify({ schema: 4, owner: { id: "now" } }));
  writeFileSync(join(dir, "server.json"), '{"mode":"local"}');
  writeFileSync(auth + ".activity.sqlite-wal", "old wal");
  const snapshot = () => Object.fromEntries(["auth.json", "server.json", "auth.json.activity.sqlite", "auth.json.activity.sqlite-wal", "tls/server.key"]
    .map((n) => [n, existsSync(join(dir, n)) ? readFileSync(join(dir, n)).toString("base64") : null]));
  const before = snapshot();
  for (const failAfter of [0, 1, 3]) {
    assert.throws(() => restoreArchive(auth, readFileSync(b.file), { failAfter }), /nothing was changed/);
    assert.deepEqual(snapshot(), before, `after a failure at step ${failAfter}`);
  }
  const leftovers = (d: string) => readdirSync(d).filter((n) => /\.(restore|tmp)$|restore-old/.test(n));
  assert.deepEqual(leftovers(dir), []);
  assert.deepEqual(leftovers(join(dir, "tls")), []);
  // A good restore removes the old journal's -wal only after the database is in place.
  restoreArchive(auth, readFileSync(b.file));
  assert.ok(!existsSync(auth + ".activity.sqlite-wal"));
  assert.deepEqual(rows(auth), ["first"]);
  assert.deepEqual(leftovers(dir), []);
});

test("a damaged database in a backup is caught while staged, before anything live changes", () => {
  const { auth } = folder();
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const files = [{ name: "auth.json", body: Buffer.from('{"schema":4}') }, { name: "activity.sqlite", body: Buffer.from("SQLite format 3\0" + "x".repeat(200)) }];
  const header = Buffer.from(JSON.stringify({ format: 1, createdAt: new Date().toISOString(), kind: "manual", version: "1",
    files: files.map((f) => ({ name: f.name, size: f.body.length, sha256: createHash("sha256").update(f.body).digest("hex") })) }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  const before = readFileSync(auth, "utf8");
  assert.throws(() => restoreArchive(auth, gzipSync(Buffer.concat([MAGIC, len, header, ...files.map((f) => f.body)]))), /activity.sqlite in the backup/);
  assert.equal(readFileSync(auth, "utf8"), before);
  assert.deepEqual(rows(auth), ["first"]);
});

test("exports never replace or follow a file or link; reading an archive refuses links", () => {
  const { dir, auth } = folder();
  const b = createBackup(auth, "manual", "1");
  const target = mkdtempSync(join(tmpdir(), "remote-backup-target-"));
  try {
    symlinkSync(target, join(dir, "linked"), "junction");
  } catch {
    return; // No links on this file system.
  }
  assert.throws(() => exportBackup(auth, b.id, join(dir, "linked", "copy.rsbak")), /is a link/);
  assert.deepEqual(readdirSync(target), []);
  assert.throws(() => readArchiveFile(join(dir, "linked")), /is a link/);
});

test("the maintenance lock: one holder at a time, released, and a dead holder's lock is cleared", () => {
  const { dir } = folder();
  const release = holdMaintenance(dir, "restoring a backup");
  assert.equal(maintenanceHolder(dir)?.pid, process.pid);
  assert.throws(() => holdMaintenance(dir, "restoring a backup"), MaintenanceError);
  release();
  assert.equal(maintenanceHolder(dir), null);
  // A lock left by a process that has ended.
  writeFileSync(join(dir, MAINTENANCE_LOCK), JSON.stringify({ pid: 2 ** 30, host: require("node:os").hostname(), what: "x", nonce: "n", at: "" }));
  assert.equal(maintenanceHolder(dir), null);
  holdMaintenance(dir, "again")();
});
