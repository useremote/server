// Release checks without the network: signed manifests, installable-only filtering and fail-closed paths.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INSTALLER, PRODUCT, RECORD_MARK, RECORD_MAX_BYTES, RECORD_PREFIX, RECORD_SUFFIX, acceptsChannel, channelForBranch, channelMismatch, channelOfVersion, compareVersions, installableCandidates, isCanonicalVersion, isReleaseAsset, parseManifest, parseNotes, parseVersion, recordIn, releaseTag, stampVersion, versionOfTag, withoutRecord, type Channel, type GitHubAsset, type GitHubRelease, type ReleaseRecord, type ReleaseCheck } from "@remote/shared/releases";
import { DASHBOARD_INSTALL, DEVELOPMENT_BUILD, NO_KEY, buildCheck, checkForUpdates, resetUpdateChecks, runCheck } from "./update.ts";
import { trustWarnings, trustedKeys, verifyManifest, type ReleasePins } from "./update-trust.ts";
import { releasePins } from "./config.ts";
import { buildManifest, signManifest } from "../../.github/release-manifest.mjs";

const repo = "useremote/server";
const { privateKey } = generateKeyPairSync("ed25519");
const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const other = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const ml = generateKeyPairSync("ml-dsa-65");
const mlPem = ml.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const mlPin = ml.publicKey.export({ format: "raw-public" }).toString("base64");
// The pre-release key set: its own Ed25519 and ML-DSA-65 pair, for Dev releases.
const prePem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const preMl = generateKeyPairSync("ml-dsa-65");
const preMlPem = preMl.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const preMlPin = preMl.publicKey.export({ format: "raw-public" }).toString("base64");
const commit = "a".repeat(40);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

let nextId = 1;
const asset = (name: string, data: Buffer, digest?: string): GitHubAsset =>
  ({ name, size: data.length, url: `https://api.github.com/repos/${repo}/releases/assets/${nextId++}`, digest: digest ?? `sha256:${sha256(data)}` });

/** The line of the release notes that holds a record, as release.yml writes it. */
const recordLine = (record: string | Buffer) => RECORD_PREFIX + Buffer.from(record).toString("base64") + RECORD_SUFFIX;

/** A GitHub release with the text of the signed record its notes hold. */
type TestRelease = GitHubRelease & { body: string; record: string };
const withRecord = (r: TestRelease, record: string): TestRelease => ({ ...r, record, body: r.body.replace(recordLine(r.record), recordLine(record)) });

/** A release as the workflow would publish it, signed with `key`, with optional damage applied. */
function release(version: string, opts: { dual?: boolean; key?: string; mlKey?: string; tag?: string; channel?: string; prerelease?: boolean; digest?: string; noSig?: boolean } = {}): TestRelease {
  // By default each release is signed by its own channel's key set, as release.yml does.
  const pre = (channelOfVersion(version) ?? "stable") !== "stable";
  const name = INSTALLER;
  const installer = Buffer.from(`installer ${version}`);
  const dir = mkdtempSync(join(tmpdir(), "remote-release-"));
  try {
    writeFileSync(join(dir, name), installer);
    const manifest = { ...buildManifest({ dir, version, commit, engineCommit: commit, channel: channelOfVersion(version) ?? "stable" }), ...(opts.channel && { channel: opts.channel }) };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    const record = {
      manifest: bytes.toString("utf8"),
      ...(!opts.noSig && { ed25519: signManifest(bytes, opts.key ?? (pre ? prePem : pem)).signature }),
      ...(opts.dual && { mldsa65: signManifest(bytes, opts.mlKey ?? (pre ? preMlPem : mlPem), "ml-dsa-65").signature }),
    };
    const tag = opts.tag ?? releaseTag(version);
    const text = JSON.stringify(record, null, 2) + "\n";
    return { tag_name: tag, name: `v${version}`, body: `Notes for ${version}\n\n- One change\n\n${recordLine(text)}\n`, html_url: `https://github.com/${repo}/releases/tag/${tag}`, published_at: "2026-12-01T00:00:00Z", draft: false, prerelease: !!opts.prerelease, assets: [asset(name, installer, opts.digest)], record: text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const publicKey = () => signManifest(Buffer.from("x"), pem).publicKey;
const prePublicKey = () => signManifest(Buffer.from("x"), prePem).publicKey;
/** Both key sets, Ed25519 only unless ML-DSA pins are given. `noPre` leaves the pre-release set out. */
const trust = (o: { ml?: string; preMl?: string; noPre?: boolean } = {}): ReleasePins =>
  ({ stable: { ed: [publicKey()], ml: o.ml }, prerelease: { ed: o.noPre ? [] : [prePublicKey()], ml: o.preMl } });

test("strict tags: only v and a plain version count", () => {
  assert.equal(versionOfTag("v1.2.3"), "1.2.3");
  assert.equal(versionOfTag("v1.2.3-dev.1"), "1.2.3-dev.1");
  for (const t of ["server-v1.2.3", "connect-v1.2.3", "V1.2.3", "vv1.2.3", "1.2.3", "v1.2", "v1.2.3 ", " v1.2.3", "v1.2.3+x", "v01.2.3", "v", "", "nightly"]) assert.equal(versionOfTag(t), null, t);
});

// Review I-3: the same canonical grammar as canonical_version in crates/update/src/channel.rs.
test("versions must be canonical: no leading zeros, at most 9 digits, no empty identifiers", () => {
  for (const ok of ["0.0.0", "1.2.3", "10.20.30", "999999999.0.0", "1.2.3-dev.0", "1.2.3-dev.10", "1.2.3-rc-1.x7", "1.2.3-0a"]) {
    assert.ok(isCanonicalVersion(ok), ok);
  }
  for (const bad of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-dev.01", "1.2.3-00", "1000000000.0.0", "1.2.3-dev.1234567890", "1.2.3-", "1.2.3-dev..1", "1.2.3-dev.", "1.2", "vv1.2.3", " 1.2.3"]) {
    assert.ok(!isCanonicalVersion(bad), bad);
  }
  assert.throws(() => stampVersion("01.4.0", "stable"));
  const good = { schema: 1, product: "remote-server", channel: "stable", version: "1.0.0", commit, engineCommit: commit, files: [{ name: "a.exe", size: 1, sha256: "b".repeat(64) }] };
  assert.equal(typeof parseManifest(JSON.stringify({ ...good, version: "1.00.0" })), "string", "a manifest version must be canonical");
});

// Review M-1: stable releases are signed only by the stable key set, Dev releases only by the pre-release set.
test("each channel verifies only against its own key set", async () => {
  const list = [
    release("2.0.0", { dual: true }),
    release("2.0.1", { dual: true, key: prePem, mlKey: preMlPem }),
    release("2.0.2", { dual: true, mlKey: preMlPem }),
    release("2.1.0-dev.1", { dual: true, prerelease: true }),
    release("2.1.0-dev.2", { dual: true, prerelease: true, key: pem, mlKey: mlPem }),
    release("2.1.0-dev.3", { dual: true, prerelease: true, mlKey: mlPem }),
    release("2.2.0-dev.1", { dual: true, prerelease: true }),
    release("2.2.0-dev.2", { dual: true, prerelease: true, key: pem, mlKey: mlPem }),
  ];
  const pins = trust({ ml: mlPin, preMl: preMlPin });
  const versions = async (p: ReleasePins, channel: Channel = "dev") => buildCheck("1.0.0", list, p, channel).releases.map((r) => r.version);
  // At most five candidates are read per check, so stable and pre-release are checked apart.
  assert.deepEqual(await versions(pins, "stable"), ["2.0.0"], "a stable manifest signed by pre-release keys is refused");
  assert.deepEqual(await versions(pins), ["2.2.0-dev.1", "2.1.0-dev.1"], "Dev manifests signed by stable keys are refused");
  // A copy with no pre-release keys simply never lists Dev releases.
  const stableOnly = buildCheck("1.0.0", list, trust({ ml: mlPin, noPre: true }), "dev");
  assert.deepEqual(stableOnly.releases.map((r) => r.version), ["2.0.0"]);
  assert.equal(stableOnly.blocked, DASHBOARD_INSTALL);
  // Without stable keys, stable releases aren't listed either.
  assert.deepEqual(await versions({ stable: { ed: [] }, prerelease: pins.prerelease }, "stable"), []);
});

test("partly configured key sets are reported at startup (L-4)", () => {
  assert.deepEqual(trustWarnings(trust({ ml: mlPin, preMl: preMlPin })), []);
  const warnings = trustWarnings(trust({ ml: mlPin }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /pre-release.*REMOTE_PRERELEASE_PUBLIC_KEY but no REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY.*not post-quantum/);
  assert.match(trustWarnings(trust())[0]!, /stable.*REMOTE_RELEASE_PUBLIC_KEY but no REMOTE_RELEASE_MLDSA65_PUBLIC_KEY.*not post-quantum/);
  assert.match(trustWarnings({ stable: { ed: [], ml: mlPin }, prerelease: { ed: [] } })[0]!, /trusts no release/);
  assert.deepEqual(trustWarnings({ stable: { ed: [] }, prerelease: { ed: [] } }), [], "nothing configured is reported by the check itself (NO_KEY)");
  const env = { REMOTE_RELEASE_PUBLIC_KEY: "a", REMOTE_PRERELEASE_PUBLIC_KEY: "b", REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY: "c" };
  assert.deepEqual(releasePins(env), { stable: { ed: ["a"], ml: undefined }, prerelease: { ed: ["b"], ml: "c" } });
  // With nothing set, the built-in keys apply, both halves of each set and never one shared between them.
  const built = releasePins({});
  for (const set of [built.stable, built.prerelease]) {
    assert.deepEqual(set.ed.map((k) => Buffer.from(k, "base64").length), [32]);
    assert.equal(Buffer.from(set.ml!, "base64").length, 1952);
  }
  assert.notEqual(built.stable.ed[0], built.prerelease.ed[0]);
  assert.notEqual(built.stable.ml, built.prerelease.ml);
});

// Review A-5: a check started for one channel must never answer a request made after the channel changed.
test("concurrent checks are kept per channel", async () => {
  resetUpdateChecks();
  try {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let runs = 0;
    const run = async (channel: Channel): Promise<ReleaseCheck> => {
      runs++;
      if (channel === "stable") await gate;
      return { current: "1.0.0", channel, releases: [] };
    };
    const stable = checkForUpdates(false, run, "stable");
    const sameStable = checkForUpdates(false, run, "stable");
    const dev = checkForUpdates(false, run, "dev");
    assert.equal((await dev).channel, "dev", "the dev request doesn't wait for or take the stable one");
    open();
    assert.equal((await stable).channel, "stable");
    assert.equal(await sameStable, await stable, "requests for the same channel share one check");
    assert.equal(runs, 2);
    // Finished checks are cached per channel too.
    await runCheck("stable", async () => [], "development");
    await runCheck("dev", async () => [], "development");
    const never = async (): Promise<ReleaseCheck> => assert.fail("a cached channel is not checked again");
    assert.equal((await checkForUpdates(false, never, "stable")).channel, "stable");
    assert.equal((await checkForUpdates(false, never, "dev")).channel, "dev");
  } finally {
    resetUpdateChecks();
  }
});

test("asset addresses must be this repository's asset API", () => {
  assert.ok(isReleaseAsset(`https://api.github.com/repos/${repo}/releases/assets/12`, repo));
  for (const u of [`http://api.github.com/repos/${repo}/releases/assets/12`, `https://github.com/${repo}/releases/download/v1/x`, `https://api.github.com/repos/evil/remote/releases/assets/12`, `https://api.github.com/repos/${repo}/releases/assets/12/../../x`, `https://api.github.com/repos/${repo}/releases/assets/12?x=1`])
    assert.equal(isReleaseAsset(u, repo), false, u);
});

test("installable-only: drafts, pre-releases, odd tags and older versions are left out", () => {
  const list = [release("0.2.0"), release("0.3.0"), release("0.1.0"), release("0.4.0", { prerelease: true }), release("0.5.0", { tag: "server-v0.5.0" }), release("0.6.0", { tag: "connect-v0.6.0" }), { ...release("0.7.0"), draft: true }];
  assert.deepEqual(installableCandidates("0.1.0", list).map((c) => c.version), ["0.3.0", "0.2.0"]);
});

test("without a trusted key, no release is offered", async () => {
  const list = [release("0.2.0")];
  const check = buildCheck("0.1.0", list, { stable: { ed: [] }, prerelease: { ed: [] } });
  assert.equal(check.blocked, NO_KEY);
  assert.equal(check.channel, "stable");
  assert.ok(check.checkedAt);
  assert.deepEqual(check.releases, []);
});

test("with a trusted key, only releases whose signature, tag, channel and checksums agree are listed", async () => {
  const list = [
    release("0.2.0"),
    release("0.3.0", { key: other }),
    release("0.4.0", { channel: "dev" }),
    release("0.5.0", { digest: `sha256:${"0".repeat(64)}` }),
  ];
  const check = buildCheck("0.1.0", list, trust());
  assert.deepEqual(check.releases.map((r) => r.version), ["0.2.0"]);
  const [r] = check.releases;
  assert.equal(r!.verified, true);
  assert.equal(r!.installer?.name, INSTALLER);
  assert.equal(r!.installer?.sha256, sha256(Buffer.from("installer 0.2.0")));
  // The dashboard never installs itself.
  assert.equal(check.blocked, DASHBOARD_INSTALL);
});

test("a manifest moved to another tag is rejected", async () => {
  const moved = release("0.9.0");
  const list = [{ ...moved, tag_name: "v0.8.0", html_url: `https://github.com/${repo}/releases/tag/v0.8.0` }];
  const check = buildCheck("0.1.0", list, trust());
  assert.deepEqual(check.releases, []);
});

test("a pinned ML-DSA key requires both signatures regardless of release metadata", async () => {
  const check = async (list: TestRelease[], pin = mlPin) =>
    (buildCheck("0.1.0", list, trust({ ml: pin || undefined }), "stable", "stable")).releases.map((r) => r.version);
  const both = release("1.0.0", { dual: true });
  const edOnly = release("1.0.1");
  assert.deepEqual(await check([both, edOnly, release("1.0.2", { dual: true, noSig: true }), release("1.0.3", { dual: true, key: other })]), ["1.0.0"]);
  assert.deepEqual(await check([both, edOnly], ""), ["1.0.1", "1.0.0"]);
  assert.deepEqual(await check([both], generateKeyPairSync("ml-dsa-65").publicKey.export({ format: "raw-public" }).toString("base64")), []);
  assert.throws(() => trustedKeys([publicKey()], "invalid"));
  // A record that isn't JSON, or whose fields have other types, is refused like a bad signature.
  for (const record of ["", "[]", "null", "{}", JSON.stringify({ ...JSON.parse(both.record), mldsa65: 1 })]) assert.deepEqual(await check([withRecord(both, record)]), [], record);
  // So is a release that has the installer twice.
  assert.deepEqual(await check([{ ...both, assets: [...both.assets!, ...both.assets!] }]), []);
});

test("signatures require canonical base64", () => {
  const bytes = Buffer.from("{}\n");
  const keys = trustedKeys([publicKey()], mlPin);
  const ed = signManifest(bytes, pem).signature;
  const pq = signManifest(bytes, mlPem, "ml-dsa-65").signature;
  assert.ok(verifyManifest(bytes, ed, keys, pq));
  assert.ok(!verifyManifest(bytes, ed, keys));
  assert.ok(!verifyManifest(bytes, ed.slice(0, -2), keys, pq));
  for (const bad of [pq + "\n", " " + pq, pq + "=", "A".repeat(8193), pq.slice(4)]) {
    assert.ok(!verifyManifest(bytes, ed, keys, bad));
  }
});

test("signatures bind the exact manifest bytes and a context", () => {
  const bytes = Buffer.from('{"a":1}\n');
  const { signature } = signManifest(bytes, pem);
  const keys = trustedKeys([publicKey()]);
  assert.ok(verifyManifest(bytes, signature, keys));
  assert.equal(verifyManifest(Buffer.from('{"a":2}\n'), signature, keys), false);
  assert.equal(verifyManifest(bytes, "not base64 at all", keys), false);
  assert.equal(verifyManifest(bytes, signature, []), false);
  assert.throws(() => trustedKeys(["abc"]));
});

test("manifests with bad fields are refused", () => {
  const good = { schema: 1, product: "remote-server", channel: "stable", version: "1.0.0", commit, engineCommit: commit, files: [{ name: "a.exe", size: 1, sha256: "b".repeat(64) }] };
  assert.equal(typeof parseManifest(JSON.stringify(good)), "object");
  for (const bad of [
    { ...good, schema: 2 },
    { ...good, product: "other" },
    { ...good, product: "remote" },
    { ...good, version: "v1.0.0" },
    { ...good, commit: "abc" },
    { ...good, files: [] },
    { ...good, files: [...good.files, { name: "b.exe", size: 1, sha256: "b".repeat(64) }] },
    { ...good, files: [{ name: "../a.exe", size: 1, sha256: "b".repeat(64) }] },
    { ...good, files: [{ name: "a.exe", size: 0, sha256: "b".repeat(64) }] },
    { ...good, files: [{ name: "a.exe", size: 1, sha256: "B".repeat(64) }] },
  ])
    assert.equal(typeof parseManifest(JSON.stringify(bad)), "string", JSON.stringify(bad));
  assert.equal(typeof parseManifest("{"), "string");
});

// The release workflow's two jobs, as they run the script: build has no signing key, and sign runs only when
// at least one public pin is configured.
test("the build job says the sign job will sign only when the public key lets that job run, and both write the same manifest", () => {
  const script = fileURLToPath(new URL("../../.github/release-manifest.mjs", import.meta.url));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(REMOTE_RELEASE_|GITHUB_REF$)/i.test(name)));
  const dir = mkdtempSync(join(tmpdir(), "remote-manifest-"));
  const run = (env: Record<string, string>) => {
    rmSync(join(dir, "record.json"), { force: true });
    const out = execFileSync(process.execPath, [script, dir], { env: { ...inherited, GITHUB_REF: "refs/heads/main", ...env }, encoding: "utf8" });
    return { out, bytes: readFileSync(join(dir, "manifest.json")), signed: existsSync(join(dir, "record.json")) };
  };
  try {
    writeFileSync(join(dir, INSTALLER), "installer");
    const key = publicKey();
    const build = run({ REMOTE_RELEASE_SIGN_LATER: "1", REMOTE_RELEASE_PUBLIC_KEY: key, REMOTE_RELEASE_MLDSA65_PUBLIC_KEY: mlPin });
    assert.match(build.out, /The sign job signs this same manifest\./);
    assert.doesNotMatch(build.out, /::warning::/);
    const skipped = run({ REMOTE_RELEASE_SIGN_LATER: "1", REMOTE_RELEASE_PUBLIC_KEY: "" });
    assert.doesNotMatch(skipped.out, /sign job/);
    assert.match(skipped.out, /::warning::REMOTE_RELEASE_SIGNING_KEY isn't set, so the manifest is unsigned\./);
    const sign = run({ REMOTE_RELEASE_SIGNING_KEY: pem, REMOTE_RELEASE_PUBLIC_KEY: key, REMOTE_RELEASE_MLDSA65_SIGNING_KEY: mlPem, REMOTE_RELEASE_MLDSA65_PUBLIC_KEY: mlPin });
    assert.deepEqual([build.signed, skipped.signed, sign.signed], [false, false, true]);
    assert.ok(build.bytes.equals(skipped.bytes) && build.bytes.equals(sign.bytes), "build and sign write the same bytes");
    const record = JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as ReleaseRecord;
    assert.equal(record.manifest, build.bytes.toString("utf8"));
    assert.ok(verifyManifest(build.bytes, record.ed25519, trustedKeys([key], mlPin), record.mldsa65));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the README and Add device download the newest installer, and no fixed version", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const downloads = (text: string, name: string) => text.match(new RegExp(`https://github\\.com/useremote/${name}/releases/[^"')\\s]*download[^"')\\s]*`, "g")) ?? [];
  const { releases } = JSON.parse(read("protocol/protocol.json"));
  const own = downloads(read("README.md"), "server");
  assert.ok(own.length, "the README has a download link");
  for (const link of own) assert.equal(link, `https://github.com/${repo}/releases/latest/download/${INSTALLER}`);
  assert.deepEqual(downloads(read("dashboard/src/components/pairing-setup.tsx"), "connect"), [`https://github.com/useremote/connect/releases/latest/download/${releases.products.connect.installer}`]);
});

// ---------- the signed record in the release notes ----------

test("release notes hold exactly one record, by the rules crates/update keeps too", () => {
  const cases = JSON.parse(readFileSync(new URL("../../protocol/release-notes.json", import.meta.url), "utf8")) as { name: string; notes: string; record?: string; error?: string }[];
  assert.ok(cases.length > 20);
  for (const { name, notes, ...expected } of cases) {
    assert.deepEqual(recordIn(notes), expected, name);
    assert.ok(!withoutRecord(notes).toLowerCase().includes(RECORD_MARK), `${name}: never shown`);
  }
  // The limit is on the record itself, to the byte.
  const line = (size: number) => `Notes\n\n${recordLine("a".repeat(size))}\n`;
  assert.deepEqual(recordIn(line(RECORD_MAX_BYTES)), { record: "a".repeat(RECORD_MAX_BYTES) });
  for (const size of [RECORD_MAX_BYTES + 1, RECORD_MAX_BYTES + 2, RECORD_MAX_BYTES + 3, RECORD_MAX_BYTES * 2]) assert.deepEqual(recordIn(line(size)), { error: "The signed record in the release notes is too large." }, String(size));
  assert.deepEqual(recordIn(recordLine(Buffer.from([0x7b, 0xff, 0x7d]))), { error: "The signed record in the release notes is damaged." }, "not UTF-8");
});

test("a release counts only with its own record, whole and once", () => {
  const good = release("1.0.0", { dual: true });
  const listed = (r: TestRelease | GitHubRelease, channel: Channel = "stable") => buildCheck("0.1.0", [r], trust({ ml: mlPin, preMl: preMlPin }), channel).releases;
  const body = (change: (s: string) => string): TestRelease => ({ ...good, body: change(good.body) });
  const newer = release("2.0.0", { dual: true });
  const dev = release("1.0.0-dev.3", { dual: true, prerelease: true });
  const line = recordLine(good.record);
  for (const [what, r] of Object.entries({
    "as published": good,
    "CRLF line breaks": body((s) => s.replaceAll("\n", "\r\n")),
    "text after it": body((s) => s + "\nMore.\n"),
    "in a code block": body((s) => s.replace(line, "```\n" + line + "\n```")),
  })) {
    const [found] = listed(r);
    assert.equal(found?.version, "1.0.0", what);
    assert.ok(!found!.notes.includes(RECORD_MARK) && !found!.notes.includes("<!--"), `${what}: the notes don't show it`);
    assert.ok(found!.notes.replaceAll("\r", "").startsWith("Notes for 1.0.0\n\n- One change"), what);
  }
  assert.equal(listed(good)[0]!.notes, "Notes for 1.0.0\n\n- One change");
  assert.deepEqual(parseNotes(listed(good)[0]!.notes).map((b) => b.kind), ["paragraph", "list"]);
  const other = JSON.parse(good.record) as ReleaseRecord;
  const signedAs = (change: object) => {
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(other.manifest), ...change }));
    return JSON.stringify({ manifest: bytes.toString(), ed25519: signManifest(bytes, pem).signature, mldsa65: signManifest(bytes, mlPem, "ml-dsa-65").signature });
  };
  assert.equal(listed(withRecord(good, signedAs({})))[0]?.version, "1.0.0", "signed again unchanged");
  for (const [what, r] of Object.entries({
    "no notes": { ...good, body: null },
    "empty notes": body(() => ""),
    "no record": body((s) => s.replace(line, "")),
    "the same record twice": body((s) => s + line),
    "another version's record too": body((s) => recordLine(newer.record) + "\n" + s),
    "a second one in a code block": body((s) => "```\n" + recordLine("{}") + "\n```\n" + s),
    "another version's record": withRecord(good, newer.record),
    "another channel's record": withRecord(good, dev.record),
    "another product's record": withRecord(good, signedAs({ product: "remote" })),
    "another product's file": withRecord(good, signedAs({ files: [{ ...JSON.parse(other.manifest).files[0], name: "Remote-Connect-Setup-x64.exe" }] })),
    "cut off": body((s) => s.slice(0, -100)),
    "cut off inside, comment closed": withRecord(good, good.record.slice(0, 3000)),
    "too large": withRecord(good, JSON.stringify({ ...other, padding: "x".repeat(RECORD_MAX_BYTES) })),
    "a versioned file name": { ...good, assets: [{ ...good.assets![0]!, name: "Remote-Server-Setup-1.0.0-x64.exe" }] },
  })) assert.deepEqual(listed(r), [], what);
  assert.equal(listed(dev, "dev")[0]?.version, "1.0.0-dev.3");
  assert.deepEqual(listed(withRecord(dev, good.record), "dev"), [], "a Dev release with a stable record");
});

// The draft job's own script from release.yml, with a stand-in for GitHub's command line (gh). CI's runners have jq.
const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";
const canDraft = spawnSync(bash, ["-c", "jq --version"]).status === 0;
test("the draft job leaves a draft only when its notes hold exactly the signed record", { skip: !canDraft && !process.env.CI && "needs bash and jq" }, () => {
  const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.doesNotMatch(workflow, /branch=updates|ref=updates|`updates`/);
  const job = workflow.split("- name: Create the draft release with its signed record\n")[1]!;
  const script = job.slice(job.indexOf("        run: |\n") + "        run: |\n".length).replace(/^ {10}/gm, "");
  const gh = `#!/usr/bin/env bash
echo "$*" >> calls.txt
case "$2" in
  view) if [ "$4" != --json ]; then exit 1; fi; cat view.json ;;
  create)
    while [ $# -gt 0 ]; do if [ "$1" = --notes-file ]; then notes="$2"; fi; shift; done
    eval "$EDIT" < "$notes" | jq -Rs --argjson draft "$DRAFT" '{isDraft: $draft, body: .}' > view.json ;;
  delete) echo deleted ;;
esac
`;
  const dir = mkdtempSync(join(tmpdir(), "remote-draft-"));
  let n = 0;
  /** Runs the job for a release. `EDIT` changes the notes on their way to GitHub. */
  const draft = ({ version = "1.2.3", channel = "stable", product = PRODUCT as string, installer = "installer", padding = "", EDIT = "cat", DRAFT = "true", CHANNEL = "" } = {}) => {
    const cwd = join(dir, String(n++));
    mkdirSync(join(cwd, "out"), { recursive: true });
    mkdirSync(join(cwd, "bin"));
    writeFileSync(join(cwd, "bin", "gh"), gh, { mode: 0o755 });
    writeFileSync(join(cwd, "out", INSTALLER), installer);
    const manifest = JSON.stringify({ product, channel, version, files: [{ name: INSTALLER, sha256: sha256(Buffer.from("installer")) }] });
    const record = JSON.stringify({ manifest, ed25519: "a", mldsa65: "b", padding }, null, 2) + "\n";
    writeFileSync(join(cwd, "out", "record.json"), record);
    writeFileSync(join(cwd, "draft.sh"), `export PATH="$PWD/bin:$PATH"\n${script}`);
    const r = spawnSync(bash, ["draft.sh"], { cwd, encoding: "utf8", env: { ...process.env, EDIT, DRAFT, CHANNEL: CHANNEL || channel, SHA: "c".repeat(40) } });
    const calls = existsSync(join(cwd, "calls.txt")) ? readFileSync(join(cwd, "calls.txt"), "utf8") : "";
    const body = existsSync(join(cwd, "view.json")) ? (JSON.parse(readFileSync(join(cwd, "view.json"), "utf8")) as { body: string }).body : "";
    return { status: r.status, out: r.stdout + r.stderr, created: /^release create /m.test(calls), deleted: /^release delete /m.test(calls), calls, body, record };
  };
  try {
    const good = draft();
    assert.equal(good.status, 0, good.out);
    assert.match(good.calls, /^release create v1\.2\.3 --draft --target c{40} --title v1\.2\.3 --notes-file notes\.md out\/Remote-Server-Setup-x64\.exe$/m);
    assert.ok(!good.deleted);
    assert.deepEqual(recordIn(good.body), { record: good.record }, "the update checks read back the record that sign made");
    assert.equal(good.body.trimEnd().split("\n").at(-1), recordLine(good.record));
    assert.deepEqual(parseNotes(withoutRecord(good.body)).map((b) => (b.kind === "list" ? b.items.length : b.kind)), ["paragraph", "heading", 12]);
    assert.match(draft({ version: "1.2.3-dev.4", channel: "dev" }).calls, /^release create v1\.2\.3-dev\.4 --draft --prerelease /m);
    assert.equal(draft({ EDIT: "sed 's/$/\\r/'" }).status, 0, "GitHub may return CRLF line breaks");

    for (const [what, options] of Object.entries({
      "no record": { EDIT: "grep -v remote-release-record" },
      "two records": { EDIT: "sed 'p'" },
      "a cut off record": { EDIT: "sed 's/.. -->$//'" },
      "another record": { EDIT: "sed 's/record:..../record:AAAA/'" },
      "an indented record": { EDIT: "sed 's/^<!--/ <!--/'" },
      "empty notes": { EDIT: "head -c 0" },
      "a published release": { DRAFT: "false" },
    })) {
      const r = draft(options);
      assert.equal(r.status, 1, `${what}: ${r.out}`);
      assert.ok(r.created && r.deleted, `${what}: the draft is deleted`);
    }
    for (const [what, options] of Object.entries({
      "the other app": { product: "remote" },
      "another channel": { channel: "dev", version: "1.2.3-dev.4", CHANNEL: "stable" },
      "a stable release with a Dev version": { version: "1.2.3-dev.4" },
      "another installer": { installer: "other" },
      "a record larger than apps read": { padding: "x".repeat(RECORD_MAX_BYTES) },
    })) {
      const r = draft(options);
      assert.notEqual(r.status, 0, what);
      assert.ok(!r.created, `${what}: nothing is created`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- release channels ----------

test("versions name their channel, and each channel takes itself and the more stable ones", () => {
  assert.equal(channelOfVersion("1.2.3"), "stable");
  assert.equal(channelOfVersion("1.2.3-dev.4"), "dev");
  for (const odd of ["1.2.3-rc.1", "1.2.3-dev", "1.2.3-dev.01", "1.2.3-beta.1", "1.2.3-experimental.1", "1.2.3-dev.1.2"]) assert.equal(channelOfVersion(odd), null, odd);
  assert.deepEqual([acceptsChannel("stable", "stable"), acceptsChannel("stable", "dev")], [true, false]);
  assert.deepEqual([acceptsChannel("dev", "stable"), acceptsChannel("dev", "dev")], [true, true]);
  assert.deepEqual(["main", "dev", "experimental", "feature/x"].map(channelForBranch), ["stable", "dev", "development", "development"]);
  assert.ok(compareVersions(parseVersion("1.0.0-dev.10")!, parseVersion("1.0.0-dev.9")!) > 0, "numeric pre-release parts");
  assert.ok(compareVersions(parseVersion("1.0.0")!, parseVersion("1.0.0-dev.9")!) > 0);
});

test("build stamps: Dev builds carry their number, stable and development none", () => {
  assert.equal(stampVersion("1.4.0", "stable"), "1.4.0");
  assert.equal(stampVersion("1.4.0", "dev", 7), "1.4.0-dev.7");
  assert.equal(stampVersion("1.4.0", "dev", "3"), "1.4.0-dev.3");
  assert.equal(stampVersion("1.4.0", "development"), "1.4.0");
  assert.throws(() => stampVersion("1.4.0", "dev"));
  assert.throws(() => stampVersion("1.4.0", "stable", 2));
  assert.throws(() => stampVersion("1.4.0-dev.1", "stable"));
});

test("candidates follow the selected channel, and GitHub's pre-release flag must match it", () => {
  const list = [release("1.0.1"), release("1.1.0-dev.2", { prerelease: true }), release("1.1.0-dev.10", { prerelease: true }), release("1.2.0-dev.1", { tag: "v1.2.0-experimental.1", prerelease: true }),
    release("1.3.0-dev.1"), release("1.3.0", { prerelease: true })];
  const versions = (channel: "stable" | "dev") => installableCandidates("1.0.0", list, channel).map((c) => c.version);
  assert.deepEqual(versions("stable"), ["1.0.1"]);
  assert.deepEqual(versions("dev"), ["1.1.0-dev.10", "1.1.0-dev.2", "1.0.1"]);
});

test("a signed manifest whose channel disagrees with its version suffix is refused", async () => {
  assert.match(channelMismatch("stable", "1.2.0-dev.1"), /isn't a stable version/);
  assert.match(channelMismatch("dev", "1.2.0"), /isn't a dev version/);
  assert.match(channelMismatch("development", "1.2.0"), /no copy of Remote takes/);
  assert.match(channelMismatch("dev", "1.2.0-dev.1", false), /full release/);
  assert.equal(channelMismatch("dev", "1.2.0-dev.1", true), "");
  // A dev, signed and published as a pre-release, whose manifest was relabelled stable.
  const relabelled = release("0.2.0-dev.1", { prerelease: true, channel: "stable" });
  const good = release("0.2.0-dev.2", { prerelease: true });
  const list = [relabelled, good];
  const check = buildCheck("0.1.0", list, trust(), "dev");
  assert.deepEqual(check.releases.map((r) => [r.version, r.channel]), [["0.2.0-dev.2", "dev"]]);
  assert.equal(check.channel, "dev");
});

test("switching to a more stable channel never offers an older release", async () => {
  const list = [release("1.0.0"), release("1.0.1"), release("1.1.0-dev.3", { prerelease: true })];
  const onDev = buildCheck("1.1.0-dev.3", list, trust(), "stable", "dev");
  assert.deepEqual(onDev.releases, [], "the dev build stays until stable is newer");
  const newer = [...list, release("1.1.0")];
  const later = buildCheck("1.1.0-dev.3", newer, trust(), "stable", "dev");
  assert.deepEqual(later.releases.map((r) => r.version), ["1.1.0"]);
});

test("a development build is never offered updates", async () => {
  const list = [release("9.0.0")];
  const check = buildCheck("0.1.0", list, trust(), "dev", "development");
  assert.deepEqual(check.releases, []);
  assert.equal(check.blocked, DEVELOPMENT_BUILD);
  assert.equal(check.buildChannel, "development");
});
