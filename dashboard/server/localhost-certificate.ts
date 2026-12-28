// The certificate for https://localhost (docs/configuration.md#https-on-this-computer).
//
// - It names localhost and nothing else, and it isn't a certificate authority: where it is trusted, it can't vouch for
//   any other site. A pair in the folder that differs in any of this is replaced, not served or trusted. Its key belongs to this computer alone: private to this account, in no backup, and apart from the
//   server's own key (tls.ts), which paired computers pin.
// - Browsers warn about it until Windows trusts it. `remote-server certificate trust` adds it to this account's trusted
//   root certificates, where Windows asks first. Nothing does that by itself.
// - Key and certificate share one file, so a new pair is in use from the next connection on.
import { execFile } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import { AsnConvert } from "@peculiar/asn1-schema";
import * as asn from "@peculiar/asn1-x509";
import { privateDir, refuseLink, system32, writePrivateFile } from "./private-files.ts";
import { step, typed } from "./steps.ts";
import { issueCertificate, RENEW_DAYS, TLS_DIR, VALID_DAYS } from "./tls.ts";

export const LOCALHOST_FILE = "localhost.pem";
/** The certificates this server asked Windows to trust, so they can be removed again. */
export const TRUST_FILE = "localhost-trust.json";
const DAY = 86400_000;
const SUBJECT = "Remote Server on this computer (localhost)";
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

const pairPath = (dataDir: string) => join(dataDir, TLS_DIR, LOCALHOST_FILE);
const trustPath = (dataDir: string) => join(dataDir, TLS_DIR, TRUST_FILE);

export type Localhost = { key: string; cert: string; notAfter: Date; /** What Windows lists the certificate by. */ thumbprint: string };

/**
 * Whether a certificate is one `ensureLocalhost` makes: for localhost alone, a server's and not an authority's, signed by
 * its own key, and saying nothing else. The file could have been put there, and this one may end up trusted.
 */
function made(x: X509Certificate): boolean {
  const { extensions = [], validity } = AsnConvert.parse(x.raw, asn.Certificate).tbsCertificate;
  const known = [asn.id_ce_subjectAltName, asn.id_ce_basicConstraints, asn.id_ce_keyUsage, asn.id_ce_extKeyUsage, asn.id_ce_subjectKeyIdentifier];
  if (extensions.length !== known.length || !known.every((id) => extensions.some((e) => e.extnID === id))) return false;
  const read = <T>(id: string, type: new () => T) => AsnConvert.parse(extensions.find((e) => e.extnID === id)!.extnValue.buffer, type);
  const names = read(asn.id_ce_subjectAltName, asn.SubjectAlternativeName);
  const limits = read(asn.id_ce_basicConstraints, asn.BasicConstraints);
  const uses = read(asn.id_ce_extKeyUsage, asn.ExtendedKeyUsage);
  return names.length === 1 && names[0]!.dNSName === "localhost"
    && !x.ca && !limits.cA && limits.pathLenConstraint === undefined
    && read(asn.id_ce_keyUsage, asn.KeyUsage).toNumber() === asn.KeyUsageFlags.digitalSignature
    && uses.length === 1 && uses[0] === SERVER_AUTH
    && x.subject === `CN=${SUBJECT}` && x.issuer === x.subject && x.verify(x.publicKey)
    && validity.notAfter.getTime().getTime() - validity.notBefore.getTime().getTime() <= (VALID_DAYS + 1) * DAY;
}

/** The pair in the folder, or null when there is none or it isn't one this server makes. */
export function readLocalhost(dataDir: string): Localhost | null {
  try {
    refuseLink(pairPath(dataDir));
    const pem = readFileSync(pairPath(dataDir), "utf8");
    const key = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n/.exec(pem)![0];
    const x = new X509Certificate(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n/.exec(pem)![0]);
    if (!x.checkPrivateKey(createPrivateKey(key)) || !made(x)) return null;
    // Written out again, so what is served and trusted is what was checked.
    const cert = x.toString();
    return { key, cert, notAfter: new Date(x.validTo), thumbprint: createHash("sha1").update(x.raw).digest("hex").toUpperCase() };
  } catch { return null; }
}

function asked(dataDir: string): string[] {
  try {
    const list = JSON.parse(readFileSync(trustPath(dataDir), "utf8")) as unknown;
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string" && /^[0-9A-F]{40}$/.test(t)) : [];
  } catch { return []; }
}

/** When a pair is replaced. A new one has to be trusted again, so a trusted one is kept until its last day. */
const renewAt = (dataDir: string, l: Localhost) => l.notAfter.getTime() - (asked(dataDir).includes(l.thumbprint) ? 1 : RENEW_DAYS) * DAY;

/** The pair to serve: the one there is, or a new one when there is none or it runs out. */
export function ensureLocalhost(dataDir: string, now = Date.now()): Localhost {
  const have = readLocalhost(dataDir);
  if (have && now < renewAt(dataDir, have)) return have;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  privateDir(join(dataDir, TLS_DIR));
  writePrivateFile(pairPath(dataDir), (privateKey.export({ type: "pkcs8", format: "pem" }) as string)
    + issueCertificate(privateKey, { dns: ["localhost"], ips: [] }, new Date(now), SUBJECT));
  return readLocalhost(dataDir)!;
}

/** Hands out the current pair for each handshake (one-port.ts), reading it again only when it changed or runs out. */
export function localhostContext(dataDir: string): () => SecureContext {
  let held: { context: SecureContext; stamp: number; until: number } | undefined;
  const stamp = () => { try { return statSync(pairPath(dataDir)).mtimeMs; } catch { return 0; } };
  return () => {
    if (!held || held.stamp !== stamp() || Date.now() >= held.until) {
      const l = ensureLocalhost(dataDir);
      held = { context: createSecureContext({ key: l.key, cert: l.cert, minVersion: "TLSv1.2" }), stamp: stamp(), until: renewAt(dataDir, l) };
    }
    return held.context;
  };
}

/** This account's trusted root certificates. Tests use their own, never the real one. */
export type Store = { has(thumbprint: string): Promise<boolean>; add(file: string): Promise<void>; remove(thumbprint: string): Promise<void> };

const run = async (exe: string, args: string[], timeout: number) => await step(typed(system32(exe), args), () => new Promise<number>((resolve) => {
  execFile(system32(exe), args, { windowsHide: true, timeout }, (e) => resolve(!e ? 0 : typeof e.code === "number" ? e.code : -1));
}), (code) => `Exit code ${code}`) === 0;
/** Windows shows its own question for each change, and waits for the answer. */
const ANSWER_MS = 5 * 60_000;
export const windowsStore: Store = {
  has: (t) => run("reg.exe", ["query", `HKCU\\Software\\Microsoft\\SystemCertificates\\Root\\Certificates\\${t}`], 5000),
  add: async (file) => { await run("certutil.exe", ["-user", "-addstore", "Root", file], ANSWER_MS); },
  remove: async (t) => { await run("certutil.exe", ["-user", "-delstore", "Root", t], ANSWER_MS); },
};
export const canTrust = () => process.platform === "win32";

/** Whether browsers on this computer accept the pair being served. */
export async function localhostTrusted(dataDir: string, store: Store = windowsStore): Promise<boolean> {
  const l = step("Read tls/localhost.pem", () => readLocalhost(dataDir), (p) => (p ? `valid until ${p.notAfter.toLocaleDateString()}` : "none that can be read"));
  if (!l || l.notAfter.getTime() <= Date.now()) return false;
  const was = step(`Look for it in tls/${TRUST_FILE}, the ones Windows was asked to trust`, () => asked(dataDir).includes(l.thumbprint), (yes) => (yes ? "found" : "not there"));
  return was && store.has(l.thumbprint);
}

/** Asks Windows to trust the pair, read and checked again for this. False when the person said no. */
export async function trustLocalhost(dataDir: string, store: Store = windowsStore): Promise<boolean> {
  const l = ensureLocalhost(dataDir);
  if (!await store.has(l.thumbprint)) {
    // certutil reads a file, and the one with the key is nobody else's to read.
    const file = join(dataDir, TLS_DIR, "localhost.crt");
    writePrivateFile(file, l.cert);
    try { await store.add(file); } finally { rmSync(file, { force: true }); }
    if (!await store.has(l.thumbprint)) return false;
  }
  writePrivateFile(trustPath(dataDir), JSON.stringify([...new Set([...asked(dataDir), l.thumbprint])]));
  return true;
}

/**
 * Takes the trust back. The key goes first, so a certificate left in Windows, because the person said no or nobody was
 * there to ask (`quiet`), can't be used by anyone. Returns how many are left there.
 */
export async function untrustLocalhost(dataDir: string, { quiet = false, store = windowsStore }: { quiet?: boolean; store?: Store } = {}): Promise<number> {
  rmSync(pairPath(dataDir), { force: true });
  const left: string[] = [];
  for (const t of asked(dataDir)) {
    if (!await store.has(t)) continue;
    if (!quiet) await store.remove(t);
    if (quiet || await store.has(t)) left.push(t);
  }
  if (left.length) writePrivateFile(trustPath(dataDir), JSON.stringify(left));
  else rmSync(trustPath(dataDir), { force: true });
  return left.length;
}
