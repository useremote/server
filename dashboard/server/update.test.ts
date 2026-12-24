// Release checks without the network: signed manifests, installable-only filtering and fail-closed paths.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RELEASE_APPS, acceptsChannel, channelForBranch, channelMismatch, channelOfVersion, compareVersions, installableCandidates, installerName, isCanonicalVersion, isReleaseAsset, parseManifest, parseVersion, recordUrl, releaseTag, stampVersion, versionOfTag, type Channel, type GitHubAsset, type GitHubRelease, type ReleaseApp, type ReleaseRecord, type ReleaseCheck } from "@remote/shared/releases";
import { DASHBOARD_INSTALL, DEVELOPMENT_BUILD, NO_KEY, buildCheck, checkForUpdates, resetUpdateChecks, runCheck } from "./update.ts";
import { trustWarnings, trustedKeys, verifyManifest, type ReleasePins } from "./update-trust.ts";
import { releasePins } from "./config.ts";
import { buildManifest, releaseVersion, signManifest } from "../../../.github/release-manifest.mjs";

const repo = "useremote/remote";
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

/** A GitHub release and the signed record the `updates` branch has for it. */
type TestRelease = GitHubRelease & { record: string };

/** A release as the workflow would publish it, signed with `key`, with optional damage applied. */
function release(version: string, opts: { dual?: boolean; key?: string; mlKey?: string; tag?: string; app?: ReleaseApp; channel?: string; prerelease?: boolean; digest?: string; noSig?: boolean } = {}): TestRelease {
  // By default each release is signed by its own channel's key set, as release.yml does.
  const pre = (channelOfVersion(version) ?? "stable") !== "stable";
  const app = opts.app ?? "server";
  const name = installerName(app, version);
  const installer = Buffer.from(`installer ${version}`);
  const dir = mkdtempSync(join(tmpdir(), "remote-release-"));
  try {
    writeFileSync(join(dir, name), installer);
    const manifest = { ...buildManifest({ app, dir, version, commit, engineCommit: commit, channel: channelOfVersion(version) ?? "stable" }), ...(opts.channel && { channel: opts.channel }) };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    const record = {
      manifest: bytes.toString("utf8"),
      ...(!opts.noSig && { ed25519: signManifest(bytes, opts.key ?? (pre ? prePem : pem)).signature }),
      ...(opts.dual && { mldsa65: signManifest(bytes, opts.mlKey ?? (pre ? preMlPem : mlPem), "ml-dsa-65").signature }),
    };
    const tag = opts.tag ?? releaseTag(app, version);
    return { tag_name: tag, name: `Server v${version}`, body: `Notes for ${version}`, html_url: `https://github.com/${repo}/releases/tag/${tag}`, published_at: "2026-12-01T00:00:00Z", draft: false, prerelease: !!opts.prerelease, assets: [asset(name, installer, opts.digest)], record: JSON.stringify(record) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const reader = (list: TestRelease[]) => async (tag: string) => list.find((r) => r.tag_name === tag)?.record ?? "";

const publicKey = () => signManifest(Buffer.from("x"), pem).publicKey;
const prePublicKey = () => signManifest(Buffer.from("x"), prePem).publicKey;
/** Both key sets, Ed25519 only unless ML-DSA pins are given. `noPre` leaves the pre-release set out. */
const trust = (o: { ml?: string; preMl?: string; noPre?: boolean } = {}): ReleasePins =>
  ({ stable: { ed: [publicKey()], ml: o.ml }, prerelease: { ed: o.noPre ? [] : [prePublicKey()], ml: o.preMl } });

test("strict tags: only the app's name and a plain version count", () => {
  assert.equal(versionOfTag("server", "server-v1.2.3"), "1.2.3");
  assert.equal(versionOfTag("connect", "connect-v1.2.3-dev.1"), "1.2.3-dev.1");
  for (const t of ["connect-v1.2.3", "v1.2.3", "1.2.3", "server-1.2.3", "server-v1.2", "server-v1.2.3 ", "server-v1.2.3+x", "server-v01.2.3", "nightly"]) assert.equal(versionOfTag("server", t), null, t);
  assert.equal(recordUrl(repo, "server-v1.2.3"), `https://api.github.com/repos/${repo}/contents/server-v1.2.3.json?ref=updates`);
});

// Review I-3: the same canonical grammar as canonical_version in apps/desktop/src/channel.rs.
test("versions must be canonical: no leading zeros, at most 9 digits, no empty identifiers", () => {
  for (const ok of ["0.0.0", "1.2.3", "10.20.30", "999999999.0.0", "1.2.3-dev.0", "1.2.3-dev.10", "1.2.3-rc-1.x7", "1.2.3-0a"]) {
    assert.ok(isCanonicalVersion(ok), ok);
  }
  for (const bad of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-dev.01", "1.2.3-00", "1000000000.0.0", "1.2.3-dev.1234567890", "1.2.3-", "1.2.3-dev..1", "1.2.3-dev.", "1.2", "vv1.2.3", " 1.2.3"]) {
    assert.ok(!isCanonicalVersion(bad), bad);
  }
  assert.throws(() => stampVersion("01.4.0", "stable"));
  const good = { schema: 1, product: "remote-server", channel: "stable", version: "1.0.0", commit, engineCommit: commit, files: [{ name: "a.exe", size: 1, sha256: "b".repeat(64) }] };
  assert.equal(typeof parseManifest(JSON.stringify({ ...good, version: "1.00.0" }), "server"), "string", "a manifest version must be canonical");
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
  const versions = async (p: ReleasePins, channel: Channel = "dev") => (await buildCheck("1.0.0", list, p, reader(list), channel)).releases.map((r) => r.version);
  // At most five candidates are read per check, so stable and pre-release are checked apart.
  assert.deepEqual(await versions(pins, "stable"), ["2.0.0"], "a stable manifest signed by pre-release keys is refused");
  assert.deepEqual(await versions(pins), ["2.2.0-dev.1", "2.1.0-dev.1"], "Dev manifests signed by stable keys are refused");
  // A copy with no pre-release keys simply never lists Dev releases.
  const stableOnly = await buildCheck("1.0.0", list, trust({ ml: mlPin, noPre: true }), reader(list), "dev");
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

test("installable-only: drafts, pre-releases, odd tags, older versions and the other app's are left out", () => {
  const list = [release("0.2.0"), release("0.3.0"), release("0.1.0"), release("0.4.0", { prerelease: true }), release("0.5.0", { tag: "v0.5.0" }), release("0.6.0", { app: "connect" }), { ...release("0.7.0"), draft: true }];
  assert.deepEqual(installableCandidates("server", "0.1.0", list).map((c) => c.version), ["0.3.0", "0.2.0"]);
});

test("without a trusted key, no release is offered", async () => {
  const list = [release("0.2.0")];
  const check = await buildCheck("0.1.0", list, { stable: { ed: [] }, prerelease: { ed: [] } }, reader(list));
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
  const check = await buildCheck("0.1.0", list, trust(), reader(list));
  assert.deepEqual(check.releases.map((r) => r.version), ["0.2.0"]);
  const [r] = check.releases;
  assert.equal(r!.verified, true);
  assert.equal(r!.installer?.name, installerName("server", "0.2.0"));
  assert.equal(r!.installer?.sha256, sha256(Buffer.from("installer 0.2.0")));
  // The dashboard never installs itself.
  assert.equal(check.blocked, DASHBOARD_INSTALL);
});

test("a manifest moved to another tag is rejected", async () => {
  const moved = release("0.9.0");
  const list = [{ ...moved, tag_name: "server-v0.8.0", html_url: `https://github.com/${repo}/releases/tag/server-v0.8.0` }];
  const check = await buildCheck("0.1.0", list, trust(), reader(list));
  assert.deepEqual(check.releases, []);
});

test("a pinned ML-DSA key requires both signatures regardless of release metadata", async () => {
  const check = async (list: TestRelease[], pin = mlPin) =>
    (await buildCheck("0.1.0", list, trust({ ml: pin || undefined }), reader(list), "stable", "stable")).releases.map((r) => r.version);
  const both = release("1.0.0", { dual: true });
  const edOnly = release("1.0.1");
  assert.deepEqual(await check([both, edOnly, release("1.0.2", { dual: true, noSig: true }), release("1.0.3", { dual: true, key: other })]), ["1.0.0"]);
  assert.deepEqual(await check([both, edOnly], ""), ["1.0.1", "1.0.0"]);
  assert.deepEqual(await check([both], generateKeyPairSync("ml-dsa-65").publicKey.export({ format: "raw-public" }).toString("base64")), []);
  assert.throws(() => trustedKeys([publicKey()], "invalid"));
  // A record that isn't JSON, or whose fields have other types, is refused like a bad signature.
  for (const record of ["", "[]", "null", "{}", JSON.stringify({ ...JSON.parse(both.record), mldsa65: 1 })]) assert.deepEqual(await check([{ ...both, record }]), [], record);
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
  assert.equal(typeof parseManifest(JSON.stringify(good), "server"), "object");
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
    assert.equal(typeof parseManifest(JSON.stringify(bad), "server"), "string", JSON.stringify(bad));
  assert.equal(typeof parseManifest("{", "server"), "string");
});

// The release workflow's two jobs, as they run the script: build has no signing key, and sign runs only when
// at least one public pin is configured.
test("the build job says the sign job will sign only when the public key lets that job run, and both write the same manifest", () => {
  const script = fileURLToPath(new URL("../../../.github/release-manifest.mjs", import.meta.url));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(REMOTE_RELEASE_|GITHUB_REF$)/i.test(name)));
  for (const app of Object.keys(RELEASE_APPS) as ReleaseApp[]) {
    const dir = mkdtempSync(join(tmpdir(), "remote-manifest-"));
    const run = (env: Record<string, string>) => {
      rmSync(join(dir, "record.json"), { force: true });
      const out = execFileSync(process.execPath, [script, app, dir], { env: { ...inherited, GITHUB_REF: "refs/heads/main", ...env }, encoding: "utf8" });
      return { out, bytes: readFileSync(join(dir, "manifest.json")), signed: existsSync(join(dir, "record.json")) };
    };
    try {
      writeFileSync(join(dir, installerName(app, releaseVersion(app))), "installer");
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
  }
});

// Each app is released on its own, and the README links each app's current installer.
test("the README's downloads are the versions the apps are at", () => {
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  for (const app of Object.keys(RELEASE_APPS) as ReleaseApp[]) {
    const version = releaseVersion(app);
    assert.ok(readme.includes(`https://github.com/${repo}/releases/download/${releaseTag(app, version)}/${installerName(app, version)}`), `README.md links ${app} ${version}`);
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
  const list = [release("1.0.1"), release("1.1.0-dev.2", { prerelease: true }), release("1.1.0-dev.10", { prerelease: true }), release("1.2.0-dev.1", { tag: "server-v1.2.0-experimental.1", prerelease: true }),
    release("1.3.0-dev.1"), release("1.3.0", { prerelease: true })];
  const versions = (channel: "stable" | "dev") => installableCandidates("server", "1.0.0", list, channel).map((c) => c.version);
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
  const check = await buildCheck("0.1.0", list, trust(), reader(list), "dev");
  assert.deepEqual(check.releases.map((r) => [r.version, r.channel]), [["0.2.0-dev.2", "dev"]]);
  assert.equal(check.channel, "dev");
});

test("switching to a more stable channel never offers an older release", async () => {
  const list = [release("1.0.0"), release("1.0.1"), release("1.1.0-dev.3", { prerelease: true })];
  const onDev = await buildCheck("1.1.0-dev.3", list, trust(), reader(list), "stable", "dev");
  assert.deepEqual(onDev.releases, [], "the dev build stays until stable is newer");
  const newer = [...list, release("1.1.0")];
  const later = await buildCheck("1.1.0-dev.3", newer, trust(), reader(newer), "stable", "dev");
  assert.deepEqual(later.releases.map((r) => r.version), ["1.1.0"]);
});

test("a development build is never offered updates", async () => {
  const list = [release("9.0.0")];
  const check = await buildCheck("0.1.0", list, trust(), reader(list), "dev", "development");
  assert.deepEqual(check.releases, []);
  assert.equal(check.blocked, DEVELOPMENT_BUILD);
  assert.equal(check.buildChannel, "development");
});
