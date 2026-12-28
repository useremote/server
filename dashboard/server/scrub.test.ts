import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { namesIn, privateHere, scrub } from "./scrub.ts";

test("the report replaces secrets, names and addresses", () => {
  const names = namesIn({ owner: { name: "Ada Lovelace", username: "ada", passwordHash: "x" }, devices: [{ name: "Attic-PC", host: "192.168.1.9" }] });
  assert.deepEqual([...names].sort(), ["192.168.1.9", "Ada Lovelace", "Attic-PC", "ada"]);
  const text = scrub([
    "Ada Lovelace (ada) opened Attic-PC from 192.168.1.44 at 09:12:05",
    "C:\\Users\\grace\\AppData\\Local\\Remote and C:/Users/grace/x, mail ada@example.com",
    "https://remote.example.com:8443/x https://localhost:5173 fe80::1c2b:3a4d 127.0.0.1",
    "LIVINGROOM grace token=abc123 https://192.168.1.20:5173/#setup=ABCD-EFGH version 0.1.0",
    "Adaptive sync stays",
  ].join("\n"), { computer: "LivingRoom", user: "grace", home: "C:\\Users\\grace", names, hosts: ["remote.example.com"] });
  for (const secret of ["Ada", "Lovelace", "Attic", "grace", "192.168", "example.com", "fe80", "abc123", "ABCD-EFGH", "LIVINGROOM"]) {
    assert.doesNotMatch(text, new RegExp(`(?<![A-Za-z])${secret}(?![a-z])`), secret);
  }
  for (const kept of ["09:12:05", "127.0.0.1", "https://localhost:5173", "Adaptive sync stays", "version 0.1.0"]) assert.ok(text.includes(kept), kept);
});

test("a name that PowerShell wrote with a code goes too", () => {
  const text = scrub(String.raw`{"path":"C:\\Users\\O\u0027Brien\\x"}`, { computer: "pc", user: "O'Brien", home: "C:\\Users\\O'Brien", names: [], hosts: [] });
  assert.doesNotMatch(text, /Brien/);
});

test("the server's own address goes also where it stands without https://", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-scrub-")), auth = join(dir, "auth.json");
  const text = "remote.example.com couldn't be found on the internet. Remote.Example.com:8443, other.example.net";
  // Also when the settings need repair.
  for (const publicUrl of ["https://remote.example.com", "remote.example.com"]) {
    writeFileSync(join(dir, "server.json"), JSON.stringify({ publicUrl, nonsense: true }));
    assert.equal(scrub(text, privateHere(auth, {})), "[address] couldn't be found on the internet. [address]:8443, other.example.net");
  }
  writeFileSync(join(dir, "server.json"), "{");
  assert.deepEqual(privateHere(auth, { REMOTE_ORIGIN: "https://desk.example:5173" }).hosts, ["desk.example"]);
  assert.equal(scrub("http://localhost:5173 on localhost", privateHere(auth, { REMOTE_ORIGIN: "http://localhost:5173" })), "http://localhost:5173 on localhost");
  assert.equal(scrub(`On ${hostname()}.`, privateHere(auth, {})), "On [computer].");
});
