import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentUserSid, icaclsArgs, privateDir, refuseLink, replacePrivateFile, writePrivateFile } from "./private-files.ts";

/** The account names or SIDs in a file's ACL, and whether it inherits any. */
function acl(path: string) {
  const out = execFileSync(`${process.env.SystemRoot || "C:\\Windows"}\\System32\\icacls.exe`, [path], { encoding: "utf8", windowsHide: true });
  return out;
}

test("icacls arguments: inheritance removed, this account and SYSTEM only", () => {
  assert.deepEqual(icaclsArgs("C:\\d\\k", "S-1-5-21-1", false), ["C:\\d\\k", "/inheritance:r", "/grant:r", "*S-1-5-21-1:F", "/grant:r", "*S-1-5-18:F", "/q"]);
  assert.deepEqual(icaclsArgs("C:\\d", "S-1-5-21-1", true).slice(3, 6), ["*S-1-5-21-1:(OI)(CI)F", "/grant:r", "*S-1-5-18:(OI)(CI)F"]);
});

test("a file that is replaced often is this account's only, whatever the folder allows", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-private-"));
  const file = join(dir, "auth.json");
  writeFileSync(file, "zero");
  if (process.platform === "win32") execFileSync("C:\\Windows\\System32\\icacls.exe", [dir, "/grant", "*S-1-1-0:(OI)(CI)R", "/q"], { windowsHide: true });
  for (const body of ["one", "two"]) replacePrivateFile(file, body);
  assert.equal(readFileSync(file, "utf8"), "two");
  if (process.platform === "win32") {
    assert.deepEqual(readdirSync(file + ".tmp"), [], "no temporary file left behind");
    const text = acl(file);
    assert.doesNotMatch(text, /Everyone|BUILTIN\\Users|Authenticated Users|BUILTIN\\Administrators/i, text);
  } else {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test("a private file and folder are this account's only, written without a fixed temp name", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-private-"));
  const folder = join(dir, "secrets");
  privateDir(folder);
  const file = join(folder, "key");
  writePrivateFile(file, "one");
  writePrivateFile(file, "two");
  assert.equal(readFileSync(file, "utf8"), "two");
  assert.deepEqual(readdirSync(folder), ["key"], "no temporary file left behind");
  assert.throws(() => writePrivateFile(file, "three", { exclusive: true }), { code: "EEXIST" });
  assert.equal(readFileSync(file, "utf8"), "two");
  if (process.platform === "win32") {
    for (const path of [folder, file]) {
      const text = acl(path);
      assert.doesNotMatch(text, /\(I\)/, `${path} inherits nothing`);
      assert.doesNotMatch(text, /Everyone|BUILTIN\\Users|Authenticated Users|BUILTIN\\Administrators/i, `${path}: ${text}`);
      assert.match(text, /NT AUTHORITY\\SYSTEM/);
    }
    assert.match(currentUserSid() ?? "", /^S-1-5-/);
  } else {
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test("links are refused for secret files and folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-private-"));
  const target = mkdtempSync(join(tmpdir(), "remote-private-target-"));
  writeFileSync(join(target, "f"), "x");
  try {
    symlinkSync(target, join(dir, "link"), "junction");
  } catch {
    return; // This file system has no links.
  }
  assert.throws(() => refuseLink(join(dir, "link")), /is a link/);
  assert.throws(() => privateDir(join(dir, "link")), /is a link/);
  assert.throws(() => writePrivateFile(join(dir, "link", "f"), "y"), /is a link/);
  assert.equal(readFileSync(join(target, "f"), "utf8"), "x");
  refuseLink(join(dir, "missing")); // A missing path is fine.
});
