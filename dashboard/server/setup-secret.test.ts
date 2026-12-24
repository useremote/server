// The setup code (setup-secret.ts): who may create the Owner while there is none. The HTTP cases are in
// setup-secret-lan.test.ts and setup-secret-local.test.ts, each with its own server configuration.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { clearSetupSecret, ensureSetupSecret, newSetupCode, normalizeSetupCode, readSetupSecret, setupSecretMatches, setupSecretPath, trustedLocalSetup } from "./setup-secret.ts";

test("a setup code is 160 random bits in readable groups, and typing slips are forgiven", () => {
  const code = newSetupCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.notEqual(newSetupCode(), code);
  const plain = code.replace(/-/g, "");
  assert.equal(normalizeSetupCode(code.toLowerCase().replace(/-/g, " ")), plain);
  assert.equal(normalizeSetupCode("0000-0000-0000-0000-0000-0000-0000-000O"), "0".repeat(32));
  assert.equal(normalizeSetupCode("short"), "");
  assert.equal(normalizeSetupCode(42), "");
});

test("the code is made once, private, matched exactly, and deleted with clear", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-setup-"));
  assert.equal(readSetupSecret(dir), null);
  const code = ensureSetupSecret(dir);
  assert.equal(ensureSetupSecret(dir), code, "the same code until it is cleared");
  assert.equal(readFileSync(setupSecretPath(dir), "utf8").trim(), code);
  assert.ok(setupSecretMatches(dir, code));
  assert.ok(setupSecretMatches(dir, code.toLowerCase()));
  assert.ok(!setupSecretMatches(dir, newSetupCode()));
  assert.ok(!setupSecretMatches(dir, ""));
  assert.ok(!setupSecretMatches(dir, undefined));
  clearSetupSecret(dir);
  assert.ok(!existsSync(setupSecretPath(dir)));
  assert.ok(!setupSecretMatches(dir, code), "no code: nothing matches");
  // A damaged file is replaced with a new code.
  writeFileSync(setupSecretPath(dir), "garbage");
  assert.match(ensureSetupSecret(dir), /^[0-9A-Z-]{39}$/);
});

const request = (remote: string, local: string, headers: Record<string, string> = {}) =>
  ({ headers, socket: { remoteAddress: remote, localAddress: local } }) as unknown as IncomingMessage;

test("only this computer, on a loopback listener with a localhost origin and no proxy, skips the code", () => {
  const local = { host: "127.0.0.1", origin: "http://localhost:5173", trustProxy: false };
  assert.ok(trustedLocalSetup(request("127.0.0.1", "127.0.0.1"), local));
  assert.ok(trustedLocalSetup(request("::1", "::1"), local));
  // Anything forwarded is never believed, even "from" loopback.
  assert.ok(!trustedLocalSetup(request("127.0.0.1", "127.0.0.1", { "x-forwarded-for": "127.0.0.1" }), local));
  assert.ok(!trustedLocalSetup(request("127.0.0.1", "127.0.0.1", { forwarded: "for=127.0.0.1" }), local));
  assert.ok(!trustedLocalSetup(request("127.0.0.1", "127.0.0.1", { "cf-connecting-ip": "127.0.0.1" }), local));
  // A proxy or tunnel on this computer connects from loopback too.
  assert.ok(!trustedLocalSetup(request("127.0.0.1", "127.0.0.1"), { ...local, trustProxy: true }));
  assert.ok(!trustedLocalSetup(request("127.0.0.1", "127.0.0.1"), { ...local, origin: "https://remote.example.com" }));
  // lan mode, or REMOTE_HOST=0.0.0.0: other computers can reach it.
  assert.ok(!trustedLocalSetup(request("192.168.1.30", "192.168.1.20"), { host: "192.168.1.20", origin: "https://192.168.1.20:5173", trustProxy: false }));
  assert.ok(!trustedLocalSetup(request("127.0.0.1", "127.0.0.1"), { ...local, host: "0.0.0.0" }));
  assert.ok(!trustedLocalSetup(request("192.168.1.30", "127.0.0.1"), local));
});
