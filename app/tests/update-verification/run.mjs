// Repeatable check of signed, versioned updates, end to end through the real code but nowhere near a real install.
//   node app/tests/update-verification/run.mjs [--keep]
//
// What runs for real:
// - .github/release-manifest.mjs, the release CLI, in throwaway git repositories whose versions are bumped (0.1.1,
//   and 0.2.0 with bridge protocol 2), and once on this checkout as is. It signs with disposable Ed25519 and ML-DSA-65 keys
//   made here, one pair per key set: stable releases with the stable set, Dev releases with the pre-release set.
//   It also has to refuse a signing key that doesn't match the public key of its channel's set and versions that disagree.
//   Both verifiers must refuse a stable manifest signed by the pre-release keys and a dev manifest signed by the stable
//   keys, and a client without pre-release keys must refuse every dev.
// - crates/update, unchanged, built by ./harness: verify, Installer::download and clean_stale as Remote Server calls them,
//   over a fake GitHub (./fake-reqwest) that serves the fixture bytes.
// - dashboard/server/update.ts verifyCandidate on the same releases, to compare the two verifiers.
//
// What does not run: the NSIS installer. It writes HKCU and %LOCALAPPDATA%, so it is never launched. The fake
// installers are inert bytes. app/src/update.rs (stop, back up, launch) has its own tests.
//
// Isolation: everything goes into one new folder in the OS temp folder, deleted at the end unless --keep. The
// cargo test process gets TEMP and TMP inside it, so staging and cleanup never touch the real temp folder. git runs
// with no global or system config. No production key, token or variable is read: REMOTE_RELEASE_*, REMOTE_UPDATE_*,
// GITHUB_* are removed from every child's environment. Nothing reaches the network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const keep = process.argv.includes("--keep");
const REPO = "useremote/server";
const TOKEN = "fixture-token-not-a-real-credential";

// Nothing from the real environment that could name a key, a token, a repository or a branch.
const scrub = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^(REMOTE_RELEASE_|REMOTE_PRERELEASE_|REMOTE_UPDATE_|GITHUB_|GH_|GIT_)/i.test(k)));
for (const k of Object.keys(process.env)) if (/^(REMOTE_RELEASE_|REMOTE_PRERELEASE_|REMOTE_UPDATE_)/i.test(k)) delete process.env[k];

const root = mkdtempSync(join(tmpdir(), "remote-upgrade-test-"));
const temp = join(root, "temp");
mkdirSync(temp);
writeFileSync(join(root, "gitconfig"), "");
const gitEnv = { ...scrub(process.env), GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const keypair = (algorithm = "ed25519") => {
  const { privateKey, publicKey } = generateKeyPairSync(algorithm);
  return { privateKey, pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), pub: publicKey.export({ format: "raw-public" }).toString("base64") };
};
const trusted = keypair();
const attacker = keypair();
const ml = keypair("ml-dsa-65");
const otherML = keypair("ml-dsa-65");
// The pre-release key set, for Dev releases.
const pre = keypair();
const preML = keypair("ml-dsa-65");
// Both sets' public pins, as every build carries them.
const pinsEnv = {
  REMOTE_RELEASE_PUBLIC_KEY: trusted.pub, REMOTE_RELEASE_MLDSA65_PUBLIC_KEY: ml.pub,
  REMOTE_PRERELEASE_PUBLIC_KEY: pre.pub, REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY: preML.pub,
};
// The sign job in `release` (main) holds the stable keys; in `release-prerelease` (dev) the pre-release keys,
// under the same secret names.
const signingEnv = { ...pinsEnv, REMOTE_RELEASE_SIGNING_KEY: trusted.pem, REMOTE_RELEASE_MLDSA65_SIGNING_KEY: ml.pem };
const preSigningEnv = { ...pinsEnv, REMOTE_RELEASE_SIGNING_KEY: pre.pem, REMOTE_RELEASE_MLDSA65_SIGNING_KEY: preML.pem };
const CONTEXT = "remote-release-manifest-v1\n";
const signWith = (bytes, key, context = CONTEXT) => sign(null, Buffer.concat([Buffer.from(context), bytes]), key.privateKey).toString("base64");
const evidence = [];
const log = (s) => { console.log(s); evidence.push(s); };

try {
  const engine = execFileSync("git", ["rev-parse", "HEAD:engine"], { cwd: repoRoot, encoding: "utf8" }).trim();

  const { INSTALLER, RECORD_PREFIX, RECORD_SUFFIX, installableCandidates, releaseTag } = await import(pathToFileURL(join(repoRoot, "packages/shared/releases.ts")).href);
  const { VERSION_FILES, releaseVersion } = await import(pathToFileURL(join(repoRoot, ".github/release-manifest.mjs")).href);

  /** The line of the release notes that holds a record, as release.yml writes it. */
  const recordLine = (record) => RECORD_PREFIX + record.toString("base64") + RECORD_SUFFIX;

  /** A throwaway copy of the files the release CLI reads, at `version`, committed with `engine` as the submodule pin. */
  function releaseRepo(version, { protocol = 1, cargoVersion = version } = {}) {
    const dir = join(root, `repo-${version}-p${protocol}-${cargoVersion}`);
    const copy = (f, fn = (s) => s) => {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), fn(readFileSync(join(repoRoot, f), "utf8")));
    };
    for (const f of VERSION_FILES) {
      copy(f, (s) => f.endsWith(".toml") ? s.replace(/^version\s*=\s*"[^"]+"/m, `version = "${cargoVersion}"`) : s.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`));
    }
    copy(".github/release-manifest.mjs");
    copy("packages/shared/releases.ts", (s) => s.replace(/BRIDGE_PROTOCOL = \d+;/, `BRIDGE_PROTOCOL = ${protocol};`));
    const git = (...a) => execFileSync("git", a, { cwd: dir, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("update-index", "--add", "--cacheinfo", `160000,${engine},engine`);
    git("-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `fixture ${version}`);
    return dir;
  }

  /** Runs the release CLI of `repo` on `out`, the way release.yml does. Returns its exit status and output. */
  function cli(repo, out, env) {
    const r = spawnSync(process.execPath, [join(repo, ".github", "release-manifest.mjs"), out], { cwd: repo, env: { ...gitEnv, ...env }, encoding: "utf8" });
    return { status: r.status, out: (r.stdout + r.stderr).trim() };
  }

  let nextId = 1000;
  const cases = [];
  /** The built file of a release: an inert installer. Returns the folder. */
  function built(name, version, { size = 70_000 } = {}) {
    const out = join(root, "out", name);
    mkdirSync(out, { recursive: true });
    // Inert bytes with an MZ prefix, never executed. Big enough to arrive in several chunks.
    const installer = Buffer.alloc(size, 0x5a);
    installer.write(`MZ fake ${version} installer for update tests, never executed\n`);
    writeFileSync(join(out, INSTALLER), installer);
    return out;
  }
  const signed = (repo, out) => cli(repo, out, { GITHUB_REF: "refs/heads/main", ...signingEnv });
  const read = (out, f) => readFileSync(join(out, f));
  const recordOf = (out) => JSON.parse(read(out, "record.json"));

  // ---------- the release CLI ----------
  const v011 = releaseRepo("0.1.1");
  const out011 = built("0.1.1", "0.1.1");
  // release.yml: the build job writes the manifest unsigned, then the sign job rebuilds it, compares and signs.
  let r = cli(v011, out011, { GITHUB_REF: "refs/heads/main", REMOTE_RELEASE_SIGN_LATER: "1", REMOTE_RELEASE_PUBLIC_KEY: trusted.pub, REMOTE_RELEASE_MLDSA65_PUBLIC_KEY: ml.pub });
  assert.equal(r.status, 0, r.out);
  assert.ok(!existsSync(join(out011, "record.json")), "the build job signs nothing");
  const buildJob = read(out011, "manifest.json");
  r = signed(v011, out011);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(read(out011, "manifest.json"), buildJob, "the sign job writes the same manifest bytes as the build job");
  assert.equal(recordOf(out011).manifest, buildJob.toString("utf8"), "the record holds the manifest's exact text");
  assert.match(recordOf(out011).ed25519, /^[A-Za-z0-9+/]{86}==$/);
  log(`cli: 0.1.1 built unsigned then signed, same ${buildJob.length} manifest bytes, signature verified below`);

  const v020 = releaseRepo("0.2.0", { protocol: 2 });
  const out020 = built("0.2.0", "0.2.0", { size: 200_000 });
  assert.equal(signed(v020, out020).status, 0);

  // On this checkout, unchanged: the real version and commit.
  const outHere = built("current", releaseVersion());
  r = cli(repoRoot, outHere, { GITHUB_REF: "refs/heads/main", ...signingEnv });
  assert.equal(r.status, 0, r.out);
  const hereManifest = JSON.parse(read(outHere, "manifest.json"));
  log(`cli: this checkout signed as ${hereManifest.version} commit ${hereManifest.commit.slice(0, 8)} engine ${hereManifest.engineCommit.slice(0, 8)} protocol ${hereManifest.protocol}`);

  // A feature branch build: development channel, never signed.
  const outDevelopment = built("feature", "0.1.1");
  r = cli(v011, outDevelopment, { GITHUB_REF: "refs/heads/feature/x", ...signingEnv });
  assert.equal(r.status, 0, r.out);
  assert.equal(JSON.parse(read(outDevelopment, "manifest.json")).channel, "development");
  assert.ok(!existsSync(join(outDevelopment, "record.json")), "a development build is left unsigned even with the key present");

  // The dev branch produces Dev builds with version 0.1.1-dev.N, signed with the pre-release set, and its channel and suffix agree.
  const outDev = built("dev", "0.1.1-dev.4");
  r = cli(v011, built("dev-stablekeys", "0.1.1-dev.4"), { GITHUB_REF: "refs/heads/dev", REMOTE_PRERELEASE: "4", ...signingEnv });
  assert.equal(r.status, 1, "the stable keys never sign a dev");
  assert.match(r.out, /does not match the public key/);
  r = cli(v011, built("stable-prekeys", "0.1.1"), { GITHUB_REF: "refs/heads/main", ...preSigningEnv });
  assert.equal(r.status, 1, "the pre-release keys never sign a stable release");
  assert.match(r.out, /does not match the public key/);
  r = cli(v011, outDev, { GITHUB_REF: "refs/heads/dev", REMOTE_PRERELEASE: "4", ...preSigningEnv });
  assert.equal(r.status, 0, r.out);
  const devManifest = JSON.parse(read(outDev, "manifest.json"));
  assert.deepEqual([devManifest.channel, devManifest.version], ["dev", "0.1.1-dev.4"]);
  assert.ok(!("dataSchema" in devManifest), "only Remote Connect's manifest records its data schema");
  // Without its pre-release number a dev build is refused rather than stamped as stable.
  r = cli(v011, built("dev-nonumber", "0.1.1"), { GITHUB_REF: "refs/heads/dev", ...preSigningEnv });
  assert.equal(r.status, 1);
  assert.match(r.out, /needs a pre-release number/);

  // Refusals.
  let nextInvalid = 0;
  for (const [variable, value] of [
    ["REMOTE_RELEASE_SIGNING_KEY", ""], ["REMOTE_RELEASE_MLDSA65_SIGNING_KEY", ""],
    ["REMOTE_RELEASE_MLDSA65_SIGNING_KEY", otherML.pem], ["REMOTE_RELEASE_MLDSA65_SIGNING_KEY", trusted.pem],
    ["REMOTE_RELEASE_PUBLIC_KEY", ""], ["REMOTE_RELEASE_MLDSA65_PUBLIC_KEY", ""],
  ]) {
    const dir = built("invalid-" + nextInvalid++, "0.1.1");
    r = cli(v011, dir, { GITHUB_REF: "refs/heads/main", ...signingEnv, [variable]: value });
    assert.equal(r.status, 1, variable);
    assert.ok(!existsSync(join(dir, "record.json")));
  }
  r = cli(v011, built("wrongkey", "0.1.1"), { GITHUB_REF: "refs/heads/main", ...signingEnv, REMOTE_RELEASE_SIGNING_KEY: attacker.pem });
  assert.equal(r.status, 1);
  assert.match(r.out, /does not match the public key/);
  r = cli(releaseRepo("0.1.1", { cargoVersion: "0.1.0" }), built("disagree", "0.1.1"), { GITHUB_REF: "refs/heads/main", ...signingEnv });
  assert.equal(r.status, 1);
  assert.match(r.out, /Versions disagree/);
  log(`cli: refuses a signing key that isn't the bundled public key of its channel's set, and versions that disagree; feature-branch builds stay unsigned; dev builds carry their number`);

  // ---------- releases as GitHub lists them ----------
  /** A GitHub release with its signed record, built from a CLI output folder, with damage applied by `edit`. `a.record` is
   *  what goes into the notes, and `a.notes` changes them after that. */
  function release(name, out, version, expect, edit = () => {}) {
    const data = read(out, INSTALLER);
    const exe = { name: INSTALLER, size: data.length, url: `https://api.github.com/repos/${REPO}/releases/assets/${nextId++}`, digest: `sha256:${sha256(data)}`, data };
    const tag = releaseTag(version);
    const rel = { tag_name: tag, name: `Remote ${version}`, body: "fixture", html_url: `https://github.com/${REPO}/releases/tag/${tag}`, published_at: "2026-12-01T00:00:00Z", draft: false, prerelease: version.includes("-") };
    const bytes = read(out, "manifest.json");
    const a = { rel, exe, assets: [exe], version, bytes, record: existsSync(join(out, "record.json")) ? recordOf(out) : { manifest: bytes.toString("utf8") } };
    edit(a);
    const serve = Object.fromEntries(a.assets.map((x) => [x.url, (x.serve ?? x.data).toString("base64")]));
    const record = Buffer.isBuffer(a.record) ? a.record : a.record && Buffer.from(JSON.stringify(a.record, null, 2) + "\n");
    if (record) a.rel.body += `\n\n${recordLine(record)}\n`;
    if (a.notes) a.rel.body = a.notes(a.rel.body);
    cases.push({ name, version: edit.version ?? version, release: { ...a.rel, assets: a.assets.map(({ name, size, url, digest }) => ({ name, size, url, digest })) }, serve, ...expect });
  }
  const resign = (a, bytes = a.bytes, key = trusted, mlKey = ml) => { a.record = { manifest: bytes.toString("utf8"), ed25519: signWith(bytes, key), mldsa65: signWith(bytes, mlKey) }; };
  const json = (m) => Buffer.from(JSON.stringify(m, null, 2) + "\n");
  /** Changes the manifest and signs it again with the trusted keys. */
  const remake = (change) => (a) => { const m = JSON.parse(a.bytes); change(m, a); resign(a, json(m)); };
  const okDownload = (out) => ({ download: { expect: "ok", sha256: sha256(read(out, INSTALLER)) } });

  // dashboard: what dashboard/server/update.ts verifyCandidate should decide.
  const ok = { verify: "ok", protocol: 1, dashboard: "ok" };
  const refused = (verify) => ({ verify, dashboard: "reject" });
  const untrusted = refused("Untrusted release.");
  const invalidAsset = refused("Invalid release asset.");
  const mismatch = refused("Release metadata mismatch.");
  release("upgrade 0.1.0 -> 0.1.1", out011, "0.1.1", { ...ok, ...okDownload(out011) });
  release("upgrade 0.1.0 -> 0.2.0 (protocol 2)", out020, "0.2.0", { ...ok, protocol: 2, ...okDownload(out020) });
  release(`this checkout ${hereManifest.version}`, outHere, hereManifest.version, { ...ok, protocol: hereManifest.protocol, ...okDownload(outHere) });
  const damaged = refused("The signed record in the release notes is damaged.");
  release("development build, unsigned", outDevelopment, "0.1.1", damaged);
  release("development build, signed anyway", outDevelopment, "0.1.1", untrusted, (a) => resign(a));
  const legacy = { ...ok, legacy: true };
  const stripML = (a) => { delete a.record.mldsa65; };
  release("Ed-only client, both signatures", out011, "0.1.1", legacy);
  release("Ed-only client, Ed-only release", out011, "0.1.1", legacy, stripML);
  release("dual client, Ed-only release", out011, "0.1.1", untrusted, stripML);
  const noRecord = refused("The release notes have no signed record.");
  const twoRecords = refused("The release notes have more than one signed record.");
  release("notes without a record", out011, "0.1.1", noRecord, (a) => { a.record = null; });
  release("no notes", out011, "0.1.1", noRecord, (a) => { a.notes = () => null; });
  release("notes with CRLF", out011, "0.1.1", ok, (a) => { a.notes = (s) => s.replaceAll("\n", "\r\n"); });
  release("notes after the record", out011, "0.1.1", ok, (a) => { a.notes = (s) => s + "More.\n"; });
  release("the only record in a code block", out011, "0.1.1", ok, (a) => { a.notes = (s) => s.replace("<!--", "```\n<!--") + "```\n"; });
  release("the same record twice", out011, "0.1.1", twoRecords, (a) => { a.notes = (s) => s + recordLine(read(out011, "record.json")); });
  release("another release's record before it", out011, "0.1.1", twoRecords, (a) => { a.notes = (s) => recordLine(read(out020, "record.json")) + "\n" + s; });
  release("another record in a code block", out011, "0.1.1", twoRecords, (a) => { a.notes = (s) => "```\n" + recordLine(Buffer.from("{}")) + "\n```\n" + s; });
  release("notes cut off in the record", out011, "0.1.1", damaged, (a) => { a.notes = (s) => s.slice(0, -100); });
  release("record cut off, comment closed", out011, "0.1.1", damaged, (a) => { a.record = read(out011, "record.json").subarray(0, 3000); });
  release("record isn't JSON", out011, "0.1.1", damaged, (a) => { a.record = Buffer.from("<html>"); });
  release("record too large", out011, "0.1.1", refused("The signed record in the release notes is too large."), (a) => { a.record.padding = "x".repeat(64 * 1024); });
  release("record of a newer version", out011, "0.1.1", untrusted, (a) => { a.record = recordOf(out020); });
  release("record of a Dev version", out011, "0.1.1", untrusted, (a) => { a.record = recordOf(outDev); });
  release("Dev release with a stable record", outDev, "0.1.1-dev.4", untrusted, (a) => { a.record = recordOf(out011); });
  release("ML-DSA wrong signing key", out011, "0.1.1", untrusted, (a) => { a.record.mldsa65 = signWith(a.bytes, otherML); });
  for (const [name, key] of [["ed25519", trusted], ["mldsa65", ml]]) {
    release(`${name} without the context`, out011, "0.1.1", untrusted, (a) => { a.record[name] = signWith(a.bytes, key, ""); });
    release(`${name} noncanonical`, out011, "0.1.1", untrusted, (a) => { a.record[name] = " " + a.record[name]; });
    release(`${name} not text`, out011, "0.1.1", damaged, (a) => { a.record[name] = 1; });
  }
  release("signed by another key", out011, "0.1.1", untrusted, (a) => resign(a, a.bytes, attacker));
  release("manifest changed after signing", out011, "0.1.1", untrusted, (a) => { a.record.manifest += " "; });
  const retag = (a) => { a.rel.tag_name = releaseTag("0.1.2"); a.rel.html_url = `https://github.com/${REPO}/releases/tag/${a.rel.tag_name}`; };
  retag.version = "0.1.2";
  release("0.1.1 record and file moved to 0.1.2", out011, "0.1.1", untrusted, retag);
  release("release page in another repo", out011, "0.1.1", refused("Invalid release origin."), (a) => { a.rel.html_url = a.rel.html_url.replace(REPO, "someone/remote"); });
  release("installer served by another repo", out011, "0.1.1", invalidAsset, (a) => { a.exe.url = "https://api.github.com/repos/someone/remote/releases/assets/1"; });
  release("installer asset missing", out011, "0.1.1", invalidAsset, (a) => { a.assets.length = 0; });
  release("installer listed twice", out011, "0.1.1", invalidAsset, (a) => { a.assets.push({ ...a.exe }); });
  release("installer has no GitHub digest", out011, "0.1.1", mismatch, (a) => { a.exe.digest = null; });
  release("installer listed at another size", out011, "0.1.1", mismatch, (a) => { a.exe.size += 1; });
  release("installer replaced on the release", out011, "0.1.1", mismatch, (a) => { a.exe.data = Buffer.from(a.exe.data); a.exe.data[100] ^= 1; a.exe.digest = `sha256:${sha256(a.exe.data)}`; });
  release("installer swapped at download", out011, "0.1.1", { ...ok, download: { expect: "Installer integrity check failed." } }, (a) => { a.exe.serve = Buffer.from(a.exe.data); a.exe.serve[100] ^= 1; });
  release("installer longer at download", out011, "0.1.1", { ...ok, download: { expect: "Release asset too large." } }, (a) => { a.exe.serve = Buffer.concat([a.exe.data, Buffer.from("x")]); });
  release("installer over 256 MiB", out011, "0.1.1", refused("Installer too large."), remake((m, a) => { m.files[0].size = a.exe.size = 300 * 1024 * 1024; }));
  release("the other app's signed manifest", out011, "0.1.1", untrusted, remake((m) => { m.product = "remote"; }));
  release("manifest names another file", out011, "0.1.1", refused("Missing signed file."), remake((m) => { m.files[0].name = "Remote-Connect-Setup-x64.exe"; }));
  release("installer under a versioned name", out011, "0.1.1", invalidAsset, (a) => { a.exe.name = "Remote-Server-Setup-0.1.1-x64.exe"; });
  release("manifest lists a second file", out011, "0.1.1", untrusted, remake((m) => { m.files.push({ name: "notes.txt", size: 5, sha256: sha256("sums\n") }); }));
  release("manifest commit in upper case", out011, "0.1.1", untrusted, remake((m) => { m.commit = "A".repeat(40); }));
  // Key sets (review M-1): each channel verifies only against its own set.
  release("dev signed by the pre-release set", outDev, "0.1.1-dev.4", { ...ok, ...okDownload(outDev) });
  release("stable signed by the pre-release set", out011, "0.1.1", untrusted, (a) => resign(a, a.bytes, pre, preML));
  release("stable, pre-release Ed25519 only", out011, "0.1.1", untrusted, (a) => resign(a, a.bytes, pre, ml));
  release("stable, pre-release ML-DSA only", out011, "0.1.1", untrusted, (a) => resign(a, a.bytes, trusted, preML));
  release("dev signed by the stable set", outDev, "0.1.1-dev.4", untrusted, (a) => resign(a));
  release("dev, stable ML-DSA only", outDev, "0.1.1-dev.4", untrusted, (a) => resign(a, a.bytes, pre, ml));
  release("dev relabelled stable, pre-release set", outDev, "0.1.1-dev.4", untrusted, (a) => { const m = JSON.parse(a.bytes); m.channel = "stable"; resign(a, json(m), pre, preML); });
  release("dev, client without pre-release keys", outDev, "0.1.1-dev.4", { noPrerelease: true, ...refused("No trusted key for this channel.") });
  for (const [name, tag] of [["a leading zero", releaseTag("00.1.1")], ["no v", "0.1.1"], ["this app's name", "server-v0.1.1"], ["the other app's name", "connect-v0.1.1"]]) {
    release(`tag with ${name}`, out011, "0.1.1", refused("Invalid release version."), (a) => { a.rel.tag_name = tag; a.rel.html_url = `https://github.com/${REPO}/releases/tag/${tag}`; });
  }

  // ---------- the dashboard's verifier ----------
  const { verifyCandidate } = await import(pathToFileURL(join(repoRoot, "dashboard/server/update.ts")).href);
  const { releaseTrust } = await import(pathToFileURL(join(repoRoot, "dashboard/server/update-trust.ts")).href);
  const mismatched = [];
  for (const c of cases) {
    const [candidate] = installableCandidates("0.0.0", [c.release], "dev");
    const trust = releaseTrust({
      stable: { ed: [trusted.pub], ml: c.legacy ? undefined : ml.pub },
      prerelease: { ed: c.noPrerelease ? [] : [pre.pub], ml: c.legacy || c.noPrerelease ? undefined : preML.pub },
    });
    const result = candidate ? verifyCandidate(candidate, trust) : "not a candidate";
    const verdict = typeof result === "string" ? "reject" : "ok";
    c.dashboardResult = typeof result === "string" ? result : "ok";
    if (verdict !== c.dashboard) mismatched.push(`${c.name}: dashboard ${verdict} (${c.dashboardResult}), expected ${c.dashboard}`);
  }
  for (const c of cases) log(`dashboard: ${c.name.padEnd(40)} ${c.dashboardResult}`);
  assert.deepEqual(mismatched, [], mismatched.join("\n"));

  // ---------- the app's verifier, staging and cleanup ----------
  const fixtures = join(root, "fixtures.json");
  writeFileSync(fixtures, JSON.stringify({ repo: REPO, publicKey: trusted.pub, mlPublicKey: ml.pub, prereleasePublicKey: pre.pub, prereleaseMlPublicKey: preML.pub, token: TOKEN, root, cases: cases.map(({ dashboard, dashboardResult, ...c }) => c) }, null, 1));
  const harness = join(here, "harness");
  const rustup = join(homedir(), ".cargo", "bin", process.platform === "win32" ? "cargo.exe" : "cargo");
  const cargo = spawnSync(process.env.CARGO ?? (existsSync(rustup) ? rustup : "cargo"), ["test", "--quiet", "--", "--nocapture", "--test-threads=1"], {
    cwd: harness, encoding: "utf8",
    env: { ...scrub(process.env), REMOTE_UPDATE_FIXTURES: fixtures, TEMP: temp, TMP: temp, CARGO_TARGET_DIR: join(repoRoot, "app", "target", "update-harness") },
  });
  const output = (cargo.stdout ?? "") + (cargo.stderr ?? "");
  for (const line of output.split(/\r?\n/).filter((l) => /verify=|cases,|test result|^test /.test(l))) log(`app: ${line}`);
  if (cargo.status !== 0) { console.error(output); throw new Error(`cargo test failed (${cargo.status ?? cargo.error})`); }
  log(`PASS: ${cases.length} releases through the verifiers, release CLI checks, staging and cleanup in ${keep ? root : "a deleted temp folder"}`);
} finally {
  if (!keep) rmSync(root, { recursive: true, force: true });
}
