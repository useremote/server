import { test } from "node:test";
import assert from "node:assert/strict";
import { X509Certificate, createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { certPath, classifyNames, currentNames, ensureCertificate, issueCertificate, keyPath, namesFor, renewalReason, spkiPin } from "./tls.ts";
import { symlinkSync } from "node:fs";
import { pinOf } from "./pairing-pin.ts";

test("a new certificate names this computer, uses P-256, and its pin is the SPKI hash", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-tls-"));
  const c = ensureCertificate(dir, { extraNames: ["192.0.2.7"] });
  assert.equal(c.reissued, "there is no certificate yet");
  const x = new X509Certificate(c.cert);
  assert.equal(x.publicKey.asymmetricKeyDetails?.namedCurve, "prime256v1");
  assert.ok(x.verify(x.publicKey), "self-signed");
  assert.ok(x.checkIP("127.0.0.1") && x.checkIP("192.0.2.7") && x.checkHost("localhost"));
  for (const name of currentNames().dns) assert.ok(c.info.dns.includes(name));
  const expected = createHash("sha256").update(x.publicKey.export({ type: "spki", format: "der" })).digest("base64url");
  assert.equal(c.pin, expected);
  assert.equal(c.pin, pinOf(c.cert), "same pin as pairing-pin.ts reads from the certificate");
  assert.match(c.pin, /^[A-Za-z0-9_-]{43}$/);
  if (process.platform !== "win32") assert.equal(statSync(keyPath(dir)).mode & 0o777, 0o600);
});

test("reissuing keeps the key, so the pin and paired hosts stay valid", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-tls-"));
  const first = ensureCertificate(dir);
  const key = readFileSync(keyPath(dir), "utf8");
  assert.equal(ensureCertificate(dir).reissued, "", "a current certificate is kept");
  const forced = ensureCertificate(dir, { force: true });
  assert.ok(forced.reissued);
  assert.notEqual(forced.cert, first.cert);
  assert.equal(forced.pin, first.pin);
  assert.equal(readFileSync(keyPath(dir), "utf8"), key);
  // A new address or an expiring certificate is reissued with the same key too.
  const moved = ensureCertificate(dir, { extraNames: ["198.51.100.4"] });
  assert.match(moved.reissued, /198\.51\.100\.4/);
  assert.equal(moved.pin, first.pin);
  const later = ensureCertificate(dir, { now: new Date(Date.now() + 720 * 86400_000) });
  assert.match(later.reissued, /expires within/);
  assert.equal(later.pin, first.pin);
  assert.equal(spkiPin(createPrivateKey(key)), first.pin);
});

test("renewalReason", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-tls-"));
  const c = ensureCertificate(dir);
  const names = { dns: c.info.dns, ips: c.info.ips };
  assert.equal(renewalReason(null, names), "there is no certificate yet");
  assert.equal(renewalReason(c.info, names), "");
  assert.match(renewalReason(c.info, { ...names, ips: [...names.ips, "203.0.113.1"] }), /doesn't name 203\.0\.113\.1/);
  assert.equal(renewalReason(c.info, names, new Date(Date.now() + 800 * 86400_000)), "the certificate has expired");
});

test("a certificate for a different key is replaced, never served with this key", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-tls-"));
  const c = ensureCertificate(dir);
  const other = mkdtempSync(join(tmpdir(), "remote-tls-"));
  ensureCertificate(other);
  writeFileSync(certPath(dir), readFileSync(certPath(other)));
  const again = ensureCertificate(dir);
  assert.ok(again.reissued);
  assert.equal(again.pin, c.pin);
  assert.equal(spkiPin(createPublicKey(again.key)), c.pin);
  assert.ok(new X509Certificate(issueCertificate(createPrivateKey(again.key), { dns: ["a"], ips: ["127.0.0.1"] })).checkHost("a"));
});

test("a DNS name from REMOTE_ORIGIN goes in as a DNS name, an IP as an IP, and the server starts with it", () => {
  assert.deepEqual(namesFor("https://remote.home.arpa:8443", "192.168.1.20"), ["remote.home.arpa", "192.168.1.20"]);
  assert.deepEqual(namesFor("https://192.168.1.20:5173", "192.168.1.20"), ["192.168.1.20"]);
  assert.deepEqual(namesFor("https://[fd00::5]:5173", ""), ["fd00::5"]);
  assert.deepEqual(namesFor("https://192.168.1.20:5173", "0.0.0.0"), ["192.168.1.20"]);
  assert.deepEqual(classifyNames(["Remote.Home.Arpa", "10.0.0.2", "fd00::5", "bad name!", ""]), { dns: ["remote.home.arpa"], ips: ["10.0.0.2", "fd00::5"] });
  const dir = mkdtempSync(join(tmpdir(), "remote-tls-"));
  const c = ensureCertificate(dir, { extraNames: namesFor("https://remote.home.arpa:8443", "192.0.2.9") });
  const x = new X509Certificate(c.cert);
  assert.ok(x.checkHost("remote.home.arpa"), "DNS SAN");
  assert.ok(x.checkIP("192.0.2.9"), "IP SAN");
  assert.equal(ensureCertificate(dir, { extraNames: namesFor("https://remote.home.arpa:8443", "192.0.2.9") }).reissued, "", "the same names next time: no reissue");
});

test("the key is refused through a link (symlink or junction)", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-tls-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "remote-tls-elsewhere-"));
  try {
    symlinkSync(elsewhere, join(dir, "tls"), "junction");
  } catch {
    return; // No links on this file system.
  }
  assert.throws(() => ensureCertificate(dir), /is a link/);
});
