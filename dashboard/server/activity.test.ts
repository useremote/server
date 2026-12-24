// The activity journal: refused sign-ins capped per client address and per IPv6 /48, counted once past a cap,
// kept apart, pruned and listed by network in turn, and journals written before refused sign-ins were marked
// or grouped by network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "remote-activity-"));
process.env.REMOTE_AUTH_FILE = join(dir, "auth.json");
process.env.REMOTE_TEST_ROUTINE_KEEP = "3";
const file = join(dir, "auth.json.activity.sqlite");
const day = 86400_000;
const realNow = Date.now;
let offset = 0;
let frozen: number | undefined;
Date.now = () => frozen ?? realNow() + offset;

// A journal from before the failure mark and the streams client column, written before the module opens it.
{
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE activity (id TEXT PRIMARY KEY, owner TEXT, time TEXT, user TEXT, tag TEXT, text TEXT, target TEXT, ip TEXT, deviceId TEXT);
    CREATE TABLE streams (id TEXT PRIMARY KEY, owner TEXT, userId TEXT, user TEXT, device TEXT, started INTEGER, ended INTEGER, result TEXT);`);
  const insert = db.prepare("INSERT INTO activity VALUES (?,?,?,?,?,?,?,?,?)");
  const yesterday = new Date(Date.now() - day).toISOString();
  insert.run("old-refused", "owner", yesterday, "guess", "Sign-in", "Password sign-in failed", "", "2001:db8:9:1::5", "");
  insert.run("old-signed-in", "owner", yesterday, "Owner", "Sign-in", "Owner signed in", "", "198.51.100.1", "");
  db.prepare("INSERT INTO streams VALUES (?,?,?,?,?,?,?,?)").run("old-stream", "owner", "owner", "Owner", "Desk", 1000, 61000, "Ended");
  db.close();
}

const { activity, failedSignIn, failureClient, failureNetwork, failureLimits, records } = await import("./activity.ts");
const defaults = { ...failureLimits };

after(() => {
  Date.now = realNow;
  rmSync(dir, { recursive: true, force: true });
});

type Row = { id: string; time: string; user: string; text: string; ip: string; failure: number; network: string | null };

/** Reads the journal directly, as a second connection would. By default the owner's list is read first, which writes any counts not yet written. */
function rows(where = "1=1", { read = true } = {}) {
  if (read) records("owner");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT id, time, user, text, ip, failure, network FROM activity WHERE ${where} ORDER BY rowid`).all().map(row => ({ ...row }) as Row);
  } finally { db.close(); }
}

const listed = () => records("owner").events.map(e => String(e.id));
const counted = (n: number, from: string) => `${n} further refused sign-in${n === 1 ? "" : "s"} from ${from} not recorded`;

test("journals from before the failure mark keep their rows, and earlier refused sign-ins are marked and grouped by network", () => {
  const { history, events, lastSignIn: before } = records("owner");
  assert.deepEqual(events.map(e => e.id).sort(), ["old-refused", "old-signed-in"]);
  assert.equal(before.size, 0, "a row from before account ids names no account until the schema 4 migration backfills it");
  assert.deepEqual(history.map(h => [h.id, h.client, h.duration, h.access]), [["old-stream", "", "0h 1m 0s", ""]]);
  assert.deepEqual(rows().map(r => [r.id, r.failure, r.network]), [["old-refused", 1, "2001:db8:9::/48"], ["old-signed-in", 0, null]]);
});

test("refused sign-ins are capped per client address, then counted in one row, and other addresses are unaffected", () => {
  for (let i = 0; i < 15; i++) failedSignIn("owner", "guess" + i + "", "Password sign-in failed", "203.0.113.5");
  // The same address seen as IPv4-mapped IPv6 shares the allowance.
  failedSignIn("owner", "mapped", "Password sign-in failed", "::ffff:203.0.113.5");
  failedSignIn("owner", "other", "Member sign-in code refused", "203.0.113.6");
  const flood = rows("ip='203.0.113.5'");
  assert.equal(flood.length, 11, "10 attempts and one count");
  assert.deepEqual(flood.slice(0, 10).map(r => r.user), Array.from({ length: 10 }, (_, i) => "guess" + i + ""));
  assert.deepEqual([flood[10]!.text, flood[10]!.user], [counted(6, "this address"), "Several accounts"]);
  assert.ok(flood.every(r => r.failure === 1 && r.network === "203.0.113.5"));
  assert.deepEqual(rows("ip='203.0.113.6'").map(r => r.text), ["Member sign-in code refused"]);
  assert.ok(listed().includes(flood[10]!.id), "the owner sees the count");

  // A new window starts a new allowance and a new count.
  offset += failureLimits.windowMs;
  failedSignIn("owner", "later", "Passkey sign-in failed", "203.0.113.5");
  assert.equal(rows("ip='203.0.113.5'").at(-1)!.user, "later");
});

test("an IPv6 /64 counts as one client address, and a /48 as one network", () => {
  assert.equal(failureClient("2001:db8::1"), "2001:db8::/64");
  assert.equal(failureClient("2001:DB8:0:0:ffff::2"), "2001:db8::/64");
  assert.equal(failureClient("2001:0db8:0000:0000:0000:0000:0000:0001"), "2001:db8::/64");
  assert.equal(failureClient("2001:db8:0:1::1"), "2001:db8:0:1::/64");
  assert.equal(failureClient("fe80::1%eth0"), "fe80::/64");
  assert.equal(failureClient("::1"), "::/64");
  assert.equal(failureClient("::ffff:10.1.2.3"), "10.1.2.3");
  assert.equal(failureClient("10.1.2.3"), "10.1.2.3");
  assert.equal(failureClient(""), "unknown");
  assert.equal(failureNetwork("2001:db8:5:1::1"), "2001:db8:5::/48");
  assert.equal(failureNetwork("2001:db8:0:ffff::1"), "2001:db8::/48");
  assert.equal(failureNetwork("::ffff:10.1.2.3"), "10.1.2.3");
  assert.equal(failureNetwork("10.1.2.3"), "10.1.2.3");

  offset += failureLimits.windowMs;
  for (let i = 1; i <= 12; i++) failedSignIn("owner", "v6-u", "Password sign-in failed", "2001:db8:5::" + i.toString(16));
  const flood = rows("network='2001:db8:5::/48'");
  assert.equal(flood.length, 11, "rotating within one /64 gains nothing");
  assert.deepEqual([flood[10]!.ip, flood[10]!.text], ["2001:db8:5::/64", counted(2, "this address")]);
});

test("one /48 rotating through its /64s cannot hide, delete or stop the recording of another address's refused sign-in", () => {
  offset += failureLimits.windowMs;
  failedSignIn("owner", "friend", "Member sign-in code refused", "198.51.100.7");
  const [genuine] = rows("ip='198.51.100.7'");
  const attacker = (slash64s: number, each: number, from = 0) => {
    for (let i = from; i < from + slash64s; i++) {
      for (let j = 1; j <= each; j++) failedSignIn("owner", "victim", "Password sign-in failed", `2001:db8:abcd:${i.toString(16)}::${j.toString(16)}`);
    }
  };
  const fromAttacker = () => rows("network='2001:db8:abcd::/48'");
  const networkCount = () => fromAttacker().find(r => r.ip === "2001:db8:abcd::/48")?.text;

  // 10 /64s were enough to push a refused sign-in out of the owner's 100-row list.
  attacker(10, 12);
  assert.equal(fromAttacker().filter(r => r.text === "Password sign-in failed").length, failureLimits.perNetwork, "the /48 is capped as a whole");
  assert.equal(networkCount(), counted(120 - 20 - 2, "this network"), "every attempt past the cap is counted");
  assert.ok(listed().includes(genuine!.id));

  // About 465 /64s were enough to have it deleted by the 5,000-row limit.
  attacker(455, 12, 10);
  assert.equal(fromAttacker().length, failureLimits.perNetwork + 2, "the /48 added no rows, only counts");
  assert.equal(networkCount(), counted(465 * 12 - 20 - 2, "this network"));
  assert.equal(rows(`id='${genuine!.id}'`).length, 1);
  assert.ok(listed().includes(genuine!.id));

  // Past 1,000 tracked addresses, new addresses were no longer recorded at all.
  attacker(1200, 1, 465);
  assert.equal(networkCount(), counted(465 * 12 + 1200 - 20 - 2, "this network"));
  // More new addresses than the shared allowance holds are each still recorded on their own.
  const newcomers = Array.from({ length: failureLimits.perClient + 2 }, (_, i) => `198.51.100.${8 + i}`);
  for (const ip of newcomers) failedSignIn("owner", "friend2", "Member sign-in code refused", ip);
  const later = rows(`ip IN (${newcomers.map(ip => `'${ip}'`).join(",")})`);
  assert.deepEqual(later.map(r => r.text), newcomers.map(() => "Member sign-in code refused"));
  const shown = listed();
  assert.ok([genuine!, ...later].every(r => shown.includes(r.id)));
});

test("past the address limit, new addresses share one allowance and one count", () => {
  offset += failureLimits.windowMs;
  Object.assign(failureLimits, { clients: 2, perClient: 2 });
  try {
    for (const ip of ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5", "192.0.2.6"]) failedSignIn("owner", "x-u", "Password sign-in failed", ip);
    failedSignIn("owner", "x-u", "Password sign-in failed", "192.0.2.1");
    const recorded = rows("ip LIKE '192.0.2.%' OR (failure=1 AND ip='')").map(r => [r.ip, r.text]);
    assert.deepEqual(recorded, [
      ["192.0.2.1", "Password sign-in failed"],
      ["192.0.2.2", "Password sign-in failed"],
      ["192.0.2.3", "Password sign-in failed"],
      ["192.0.2.4", "Password sign-in failed"],
      ["", "Too many addresses: 2 further refused sign-ins from new addresses not recorded"],
      ["192.0.2.1", "Password sign-in failed"],
    ], "tracked addresses keep their own allowance");
  } finally {
    Object.assign(failureLimits, defaults);
  }
});

test("counts are written when they start, then at most once a second, and exactly when the owner reads the list", () => {
  frozen = Date.now() + failureLimits.windowMs;
  Object.assign(failureLimits, { perClient: 1 });
  try {
    for (let i = 0; i < 50; i++) failedSignIn("owner", "burst", "Password sign-in failed", "192.0.2.90");
    const unread = () => rows("ip='192.0.2.90'", { read: false }).map(r => r.text);
    assert.deepEqual(unread(), ["Password sign-in failed", counted(1, "this address")], "49 attempts cost one write");
    frozen += 1000;
    failedSignIn("owner", "burst", "Password sign-in failed", "192.0.2.90");
    assert.deepEqual(unread().at(-1), counted(50, "this address"));
    failedSignIn("owner", "burst", "Password sign-in failed", "192.0.2.90");
    assert.deepEqual(unread().at(-1), counted(50, "this address"));
    assert.deepEqual(rows("ip='192.0.2.90'").at(-1)!.text, counted(51, "this address"));
  } finally {
    frozen = undefined;
    Object.assign(failureLimits, defaults);
  }
});

test("refused sign-ins are pruned by age, and past the row limit the busiest networks lose their oldest first", () => {
  rmSync(file);
  offset += failureLimits.windowMs;
  // Old enough to be pruned: one refused sign-in and one ordinary event.
  offset -= 31 * day;
  failedSignIn("owner", "ancient", "Password sign-in failed", "192.0.2.50");
  activity("owner", "Owner", "Settings", "Global settings updated (old)");
  offset += 31 * day;
  assert.equal(rows("user='ancient'").length, 1);

  Object.assign(failureLimits, { keepRows: 15, shown: 5, perClient: 1000 });
  try {
    // One refused sign-in from a quiet address, then a flood from another.
    failedSignIn("owner", "friend", "Password sign-in failed", "192.0.2.70");
    for (let i = 0; i < 3; i++) activity("owner", "Owner", "Device", "Connected", "", "device" + i);
    for (let i = 0; i < 30; i++) failedSignIn("owner", "flood" + i + "", "Password sign-in failed", "192.0.2.60");
    const refused = rows("failure=1");
    assert.equal(refused.length, 15, "only keepRows refused sign-ins are kept");
    assert.deepEqual(refused.map(r => r.user), ["friend", ...Array.from({ length: 14 }, (_, i) => "flood" + (i + 16) + "")],
      "the flood loses its oldest, not the quiet address's");
    assert.equal(rows("user='ancient'").length, 0, "refused sign-ins older than 30 days are deleted");
    assert.equal(rows("failure=0").length, 4, "nothing else is pruned, however old");
    assert.equal(rows("text='Global settings updated (old)'").length, 1);

    const { events } = records("owner");
    const failures = events.filter(e => rows(`id='${e.id}' AND failure=1`, { read: false }).length);
    assert.deepEqual(failures.map(e => String(e.user)).sort(), ["flood26", "flood27", "flood28", "flood29", "friend"],
      "the list takes each network in turn");
    for (const id of rows("failure=0").map(r => r.id)) assert.ok(events.some(e => e.id === id), "every other event is still listed");
    const times = events.map(e => String(e.time));
    assert.deepEqual(times, [...times].sort().reverse(), "newest first");
  } finally {
    Object.assign(failureLimits, defaults);
  }
});

test("routine sign-ins are capped per person, and other security events are never pruned", () => {
  for (let i = 0; i < 6; i++) {
    offset += 1000;
    activity("owner", "loop", "Sign-in", "Member signed in", "", "", "203.0.113.7");
  }
  activity("owner", "loop", "Sign-in", "Browser session revoked", "Edge on Windows", "", "203.0.113.7");
  activity("owner", "other", "Sign-in", "Member signed in", "", "", "203.0.113.8");
  offset += day; // the next event prunes
  activity("owner", "loop", "Sign-in", "Signed out", "", "", "203.0.113.7");
  const mine = rows("user='loop'", { read: false });
  assert.equal(mine.filter(r => r.text === "Member signed in" || r.text === "Signed out").length, 3);
  assert.equal(mine.filter(r => r.text === "Browser session revoked").length, 1);
  assert.equal(rows("user='other'", { read: false }).length, 1, "another person's rows are untouched");
});

test("routine events are capped as they are recorded and listed apart, so they can't push out other security events", () => {
  offset += 1000;
  activity("owner", "Owner", "Settings", "Password changed", "", "", "198.51.100.1");
  const changed = rows("text='Password changed'", { read: false })[0]!.id;
  // Members' refused terminal attempts are capped per person straight away, without waiting for the hourly prune.
  for (let i = 0; i < 6; i++) {
    offset += 10;
    activity("owner", "curious", "Terminal", "Terminal refused: not the owner", "Desk", "d1", "203.0.113.9");
  }
  assert.equal(rows("user='curious'", { read: false }).length, 3);
  // More routine rows than the security list holds, all newer than the password change.
  for (let n = 0; n < 1050; n++) {
    offset += 1;
    activity("owner", `m${n % 350}`, "Sign-in", n % 2 ? "Signed out" : "Member signed in", "", "", "203.0.113.7");
  }
  const { events } = records("owner");
  assert.ok(events.some(e => e.id === changed), "the older security event is still listed");
  assert.ok(events.filter(e => e.text === "Member signed in" || e.text === "Signed out").length <= 200, "routine rows have their own budget");
});

test("each reader sees their own events and those of the devices they manage", () => {
  activity("owner", "Ann", "Session", "Session started", "Desk", "d-ann", "203.0.113.1", "ann");
  activity("owner", "Ben", "Session", "Session started", "Den", "d-ben", "203.0.113.2", "ben");
  activity("owner", "Ben", "Pairing", "Device paired", "Den", "d-ben", "203.0.113.2", "ben");
  activity("owner", "Ben", "Invite", "User invitation created", "Link", "", "203.0.113.2", "ben");
  const see = (view: object) => records("owner", { person: "nobody", administrator: false, server: false, devices: [], others: ["d-ann", "d-ben"], ...view })
    .events.filter(e => /^d-|^$/.test(e.deviceId) && ["Ann", "Ben"].includes(e.user)).map(e => `${e.user} ${e.tag}`).sort();
  assert.deepEqual(records("owner", { person: "nobody", administrator: false, server: false, devices: [], others: [] }).events, [], "a stranger sees nothing");
  assert.deepEqual(see({ person: "ann" }), ["Ann Session"]);
  assert.deepEqual(see({ person: "ann", devices: ["d-ben"], others: ["d-ann"] }), ["Ann Session", "Ben Pairing", "Ben Session"], "and everything on a device they manage");
  assert.deepEqual(see({ administrator: true }), ["Ben Invite"], "an Admin sees the server's events, not other people's devices");
  assert.deepEqual(see({ administrator: true, server: true }), ["Ben Invite", "Ben Pairing"], "the server Owner sees devices come and go, not who used them");
});

test("journals from before refused sign-ins were grouped by network gain the column and keep every row", () => {
  rmSync(file);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE activity (id TEXT PRIMARY KEY, owner TEXT, time TEXT, user TEXT, tag TEXT, text TEXT, target TEXT, ip TEXT, deviceId TEXT,
      failure INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE streams (id TEXT PRIMARY KEY, owner TEXT, userId TEXT, user TEXT, device TEXT, started INTEGER, ended INTEGER, result TEXT, client TEXT);
    CREATE INDEX failure_activity ON activity(owner, failure, time);`);
  const insert = db.prepare("INSERT INTO activity VALUES (?,?,?,?,?,?,?,?,?,?)");
  const time = new Date(Date.now() - day).toISOString();
  insert.run("v6", "owner", time, "a-u", "Sign-in", "Password sign-in failed", "", "2001:db8:7:1::5", "", 1);
  insert.run("v4", "owner", time, "b-u", "Sign-in", "Member sign-in code refused", "", "::ffff:192.0.2.80", "", 1);
  insert.run("note", "owner", time, "c-u", "Sign-in", "Further refused sign-ins from this address not recorded for 10 minutes", "", "192.0.2.81", "", 1);
  insert.run("signed-in", "owner", time, "Owner", "Sign-in", "Owner signed in", "", "192.0.2.82", "", 0);
  db.close();

  assert.deepEqual(listed().sort(), ["note", "signed-in", "v4", "v6"]);
  assert.deepEqual(rows().map(r => [r.id, r.failure, r.network]),
    [["v6", 1, "2001:db8:7::/48"], ["v4", 1, "192.0.2.80"], ["note", 1, "192.0.2.81"], ["signed-in", 0, null]]);
  offset += failureLimits.windowMs;
  failedSignIn("owner", "d-u", "Password sign-in failed", "2001:db8:7:2::9");
  assert.deepEqual(rows("network='2001:db8:7::/48'").map(r => r.id).slice(0, 1), ["v6"], "new refused sign-ins join the old ones' network");
  assert.equal(rows("network='2001:db8:7::/48'").length, 2);
});

test("a journal deleted while the server runs is set up again", () => {
  rmSync(file);
  activity("owner", "Owner", "User", "Profile updated");
  assert.deepEqual(rows().map(r => [r.text, r.failure]), [["Profile updated", 0]]);
  offset += failureLimits.windowMs;
  failedSignIn("owner", "after", "Password sign-in failed", "192.0.2.99");
  assert.deepEqual(records("owner").events.map(e => e.text).sort(), ["Password sign-in failed", "Profile updated"]);
  assert.equal(rows("failure=1").length, 1);
});
