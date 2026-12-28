import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign, X509Certificate, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
import * as asn from "@peculiar/asn1-x509";
import { issueCertificate } from "./tls.ts";
import { ensureLocalhost, localhostContext, localhostTrusted, readLocalhost, trustLocalhost, untrustLocalhost, type Store } from "./localhost-certificate.ts";

const DAY = 86400_000;
/** Stands in for Windows. `yes`: what the person answers. */
function fake() {
  const inside = new Set<string>();
  const added: string[] = [];
  const store: Store & { yes: boolean } = {
    yes: true,
    has: async (t) => inside.has(t),
    add: async (file) => {
      const pem = readFileSync(file, "utf8");
      added.push(pem);
      if (store.yes) inside.add(new X509Certificate(pem).fingerprint.replaceAll(":", ""));
    },
    remove: async (t) => { if (store.yes) inside.delete(t); },
  };
  return { store, inside, added };
}

test("the localhost certificate names localhost only and can't vouch for anything else", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-localhost-"));
  try {
    const l = ensureLocalhost(dir);
    const x = new X509Certificate(l.cert);
    assert.equal(x.subjectAltName, "DNS:localhost");
    assert.equal(x.ca, false);
    assert.deepEqual(x.keyUsage, ["1.3.6.1.5.5.7.3.1"], "a web server, nothing else");
    assert.equal(l.thumbprint, x.fingerprint.replaceAll(":", ""));
    assert.equal(ensureLocalhost(dir).cert, l.cert, "kept between starts");
    assert.notEqual(ensureLocalhost(dir, Date.now() + 710 * DAY).key, l.key, "replaced with a new key before it runs out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `pem` with something changed and signed again, by `key` or another's. */
function altered(pem: string, key: KeyObject, change: (tbs: asn.TBSCertificate) => void) {
  const cert = AsnConvert.parse(new X509Certificate(pem).raw, asn.Certificate);
  change(cert.tbsCertificate);
  const signature = sign("sha256", Buffer.from(AsnConvert.serialize(cert.tbsCertificate)), key);
  const der = AsnConvert.serialize(new asn.Certificate({ tbsCertificate: cert.tbsCertificate, signatureAlgorithm: cert.signatureAlgorithm, signatureValue: new Uint8Array(signature).buffer }));
  return new X509Certificate(Buffer.from(der)).toString();
}

test("a pair that isn't one this server makes is replaced, never served or trusted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-localhost-"));
  const { store, inside, added } = fake();
  const file = join(dir, "tls", "localhost.pem");
  const subject = "Remote Server on this computer (localhost)";
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = (k: KeyObject) => k.export({ type: "pkcs8", format: "pem" }) as string;
  const good = issueCertificate(privateKey, { dns: ["localhost"], ips: [] }, new Date(), subject);
  const extension = (id: string, value: object, critical = true) => (t: asn.TBSCertificate) => {
    t.extensions = new asn.Extensions([...t.extensions!.filter((e) => e.extnID !== id), new asn.Extension({ extnID: id, critical, extnValue: new OctetString(AsnConvert.serialize(value)) })]);
  };
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const bad: Record<string, string> = {
    "another name": issueCertificate(privateKey, { dns: ["bank.example.com"], ips: [] }, new Date(), subject),
    "one more name": issueCertificate(privateKey, { dns: ["localhost", "bank.example.com"], ips: [] }, new Date(), subject),
    "an address": issueCertificate(privateKey, { dns: ["localhost"], ips: ["127.0.0.1"] }, new Date(), subject),
    "another subject": issueCertificate(privateKey, { dns: ["localhost"], ips: [] }, new Date(), "bank.example.com"),
    "an authority": altered(good, privateKey, extension(asn.id_ce_basicConstraints, new asn.BasicConstraints({ cA: true }))),
    "may sign certificates": altered(good, privateKey, extension(asn.id_ce_keyUsage, new asn.KeyUsage(asn.KeyUsageFlags.digitalSignature | asn.KeyUsageFlags.keyCertSign))),
    "signs code too": altered(good, privateKey, extension(asn.id_ce_extKeyUsage, new asn.ExtendedKeyUsage(["1.3.6.1.5.5.7.3.1", "1.3.6.1.5.5.7.3.3"]), false)),
    "for any use": altered(good, privateKey, (t) => { t.extensions = new asn.Extensions(t.extensions!.filter((e) => e.extnID !== asn.id_ce_extKeyUsage)); }),
    "something unknown": altered(good, privateKey, extension("1.2.3.4", new asn.BasicConstraints({ cA: false }))),
    "signed by another key": altered(good, other, () => {}),
    "from someone else": altered(good, privateKey, (t) => { t.issuer = new asn.Name([new asn.RelativeDistinguishedName([new asn.AttributeTypeAndValue({ type: "2.5.4.3", value: new asn.AttributeValue({ utf8String: "Other" }) })])]); }),
    "for a hundred years": altered(good, privateKey, (t) => { t.validity = new asn.Validity({ notBefore: new Date(), notAfter: new Date(Date.now() + 36500 * DAY) }); }),
  };
  try {
    mkdirSync(join(dir, "tls"));
    // What the changes start from passes, so each refusal below is for its change.
    writeFileSync(file, pem(privateKey) + altered(good, privateKey, () => {}));
    assert.ok(readLocalhost(dir));
    for (const [what, cert] of Object.entries(bad)) {
      writeFileSync(file, pem(privateKey) + cert);
      assert.equal(readLocalhost(dir), null, what);
      assert.equal(await localhostTrusted(dir, store), false, what);
      assert.equal(await trustLocalhost(dir, store), true);
      const x = new X509Certificate(added.at(-1)!);
      assert.equal(x.subjectAltName, "DNS:localhost", what);
      assert.ok(!inside.has(new X509Certificate(cert).fingerprint.replaceAll(":", "")), what);
      assert.ok(!x.checkPrivateKey(privateKey), "with a key of its own");
    }
    writeFileSync(file, pem(other) + good);
    assert.equal(readLocalhost(dir), null, "another key");
    // Put there while the server runs.
    const context = localhostContext(dir);
    context();
    writeFileSync(file, pem(privateKey) + bad["an authority"]);
    context();
    const now = readLocalhost(dir)!;
    assert.ok(!new X509Certificate(now.cert).checkPrivateKey(createPrivateKey(pem(privateKey))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows trusts it only after a yes, and the key goes when that is taken back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-localhost-"));
  const { store, inside, added } = fake();
  try {
    store.yes = false;
    assert.equal(await trustLocalhost(dir, store), false);
    assert.equal(await localhostTrusted(dir, store), false);
    store.yes = true;
    assert.equal(await trustLocalhost(dir, store), true);
    assert.equal(await localhostTrusted(dir, store), true);
    assert.ok(added.every((pem) => !pem.includes("PRIVATE")), "the key is never handed over");
    assert.deepEqual(readdirSync(join(dir, "tls")).sort(), ["localhost-trust.json", "localhost.pem"]);
    const trusted = readLocalhost(dir)!;

    // A trusted one is kept until its last day. The new one has to be trusted again.
    assert.equal(ensureLocalhost(dir, Date.now() + 710 * DAY).cert, trusted.cert);
    const next = ensureLocalhost(dir, Date.now() + 729.5 * DAY);
    assert.notEqual(next.cert, trusted.cert);
    assert.equal(await localhostTrusted(dir, store), false);
    assert.equal(await trustLocalhost(dir, store), true);

    // Removed by hand in Windows.
    inside.delete(next.thumbprint);
    assert.equal(await localhostTrusted(dir, store), false);

    // Uninstalling without a window can't ask, so it leaves a certificate nobody has the key of.
    assert.equal(await untrustLocalhost(dir, { quiet: true, store }), 1);
    assert.equal(readLocalhost(dir), null);
    assert.equal(await untrustLocalhost(dir, { store }), 0, "the one from before the reissue goes too");
    assert.equal(inside.size, 0);
    assert.ok(!existsSync(join(dir, "tls", "localhost-trust.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a running server uses a replaced certificate from the next connection on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-localhost-"));
  try {
    const context = localhostContext(dir);
    const first = context();
    assert.equal(context(), first);
    await untrustLocalhost(dir, { store: fake().store });
    assert.notEqual(context(), first);
    assert.ok(readLocalhost(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
