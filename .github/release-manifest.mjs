// Writes the release manifest of Remote Server and, when both signing keys are given, its signed record.
//   node .github/release-manifest.mjs <dir>
// <dir> holds the installer. manifest.json gives its size and SHA-256. record.json holds that manifest's exact text
// with both signatures, and is what the update checks read: release.yml puts it in the release's notes as one line, an
// HTML comment that GitHub doesn't show, so a release carries no file but the installer.
//
// The build stops when the files that name the version disagree about it (VERSION_FILES).
//
// The channel comes from the branch (GITHUB_REF): main is stable (v1.2.3), dev is Dev (v1.2.3-dev.N, with N from
// REMOTE_PRERELEASE). Any other branch is a development build, whose manifest is never signed.
//
// The manifest records BRIDGE_PROTOCOL (packages/shared/releases.ts), the version of the link to Remote Connect.
//
// The protected sign job supplies both PKCS#8 secrets and the same raw public pins as the build. There are two key sets:
// stable releases are signed with the stable set (environment `release`, main only) and checked against
// REMOTE_RELEASE_PUBLIC_KEY and REMOTE_RELEASE_MLDSA65_PUBLIC_KEY; Dev releases with the pre-release
// set (environment `release-prerelease`) and checked against REMOTE_PRERELEASE_PUBLIC_KEY and
// REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY. Both environments name their secrets REMOTE_RELEASE_SIGNING_KEY and
// REMOTE_RELEASE_MLDSA65_SIGNING_KEY. Run --generate-keys [stable|prerelease] only offline. See docs/releases.md#signing-keys.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE_PROTOCOL, INSTALLER, PRODUCT, SIGNATURE_CONTEXT, channelForBranch, channelMismatch, stampVersion } from "../packages/shared/releases.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
export const MANIFEST_FILE = "manifest.json";
export const RECORD_FILE = "record.json";
/** Where the version is written. All of them must agree. */
export const VERSION_FILES = ["app/tauri.conf.json", "app/Cargo.toml", "cli/package.json", "dashboard/package.json"];

function fail(message) {
  console.error(message);
  process.exit(1);
}

export function releaseVersion(repo = root) {
  const found = VERSION_FILES.map((file) => {
    const text = readFileSync(join(repo, file), "utf8");
    return [file, file.endsWith(".toml") ? /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1] : JSON.parse(text).version];
  });
  const [[first, version]] = found;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error(`${first} has version ${version}, which isn't a stable release version.`);
  if (found.some(([, v]) => v !== version)) throw new Error(`Versions disagree: ${found.map(([file, v]) => `${file} ${v}`).join(", ")}.`);
  return version;
}

export function buildManifest({ dir, version, commit, engineCommit, channel = "stable" }) {
  const name = INSTALLER;
  const path = join(dir, name);
  if (!existsSync(path)) throw new Error(`${name} is missing from ${dir}.`);
  const data = readFileSync(path);
  if (!data.length || data.length > 256 * 1024 * 1024) throw new Error("Invalid release file size.");
  const files = [{ name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") }];
  for (const [what, sha] of [["commit", commit], ["engine commit", engineCommit]]) if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`The ${what} ${sha} isn't a full SHA-1.`);
  const mismatch = channelMismatch(channel, version);
  if (mismatch) throw new Error(mismatch);
  return { schema: 1, product: PRODUCT, channel, version, commit, engineCommit, protocol: BRIDGE_PROTOCOL, files };
}

/** Signs the manifest bytes. Returns the base64 signature and the base64 raw public key. */
export function signManifest(bytes, privatePem, algorithm = "ed25519", expectedPublicKey) {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== algorithm) throw new Error("Expected a " + algorithm + " release signing key.");
  const pub = createPublicKey(key);
  const publicKey = pub.export({ format: "raw-public" }).toString("base64");
  if (expectedPublicKey !== undefined && publicKey !== expectedPublicKey) throw new Error(algorithm + " signing key does not match the public key bundled in Remote.");
  const message = Buffer.concat([Buffer.from(SIGNATURE_CONTEXT, "utf8"), bytes]);
  const signature = sign(null, message, key);
  if (!verify(null, message, pub, signature)) throw new Error(algorithm + " signature failed verification.");
  return { signature: signature.toString("base64"), publicKey };
}

/** The signed record of a manifest: its exact text and both signatures (ReleaseRecord in packages/shared/releases.ts). */
export function signRecord(bytes, edPem, mlPem, pins = {}) {
  return {
    manifest: bytes.toString("utf8"),
    ed25519: signManifest(bytes, edPem, "ed25519", pins.ed).signature,
    mldsa65: signManifest(bytes, mlPem, "ml-dsa-65", pins.ml).signature,
  };
}

/** The raw public pins a channel's signatures must match: the stable set for stable, the pre-release set otherwise. */
export function expectedPins(channel, env = process.env) {
  const prefix = channel === "stable" ? "REMOTE_RELEASE" : "REMOTE_PRERELEASE";
  return { ed: env[prefix + "_PUBLIC_KEY"] ?? "", ml: env[prefix + "_MLDSA65_PUBLIC_KEY"] ?? "" };
}

function generateKeys(set = "stable") {
  if (set !== "stable" && set !== "prerelease") fail("Choose the stable or prerelease key set.");
  const pub = set === "stable" ? "REMOTE_RELEASE" : "REMOTE_PRERELEASE";
  console.log(`# The ${set} key set. Public keys are repository variables; signing keys are secrets of the ${set === "stable" ? "release" : "release-prerelease"} environment.`);
  for (const [algorithm, suffix] of [["ed25519", ""], ["ml-dsa-65", "_MLDSA65"]]) {
    const { privateKey, publicKey } = generateKeyPairSync(algorithm);
    console.log(pub + suffix + "_PUBLIC_KEY=" + publicKey.export({ format: "raw-public" }).toString("base64"));
    console.log("REMOTE_RELEASE" + suffix + "_SIGNING_KEY=\n" + privateKey.export({ format: "pem", type: "pkcs8" }));
  }
}

function main() {
  const [dir, set, ...rest] = process.argv.slice(2);
  if (dir === "--generate-keys" && !rest.length) return generateKeys(set);
  if (!dir || set !== undefined) fail("Usage: node .github/release-manifest.mjs <dir> | --generate-keys [stable|prerelease]");
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const ref = process.env.GITHUB_REF ?? "";
    const build = channelForBranch(ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "");
    const channel = build === "development" ? "stable" : build;
    const version = stampVersion(releaseVersion(), channel, channel === "stable" ? undefined : process.env.REMOTE_PRERELEASE);
    const commit = git("rev-parse", "HEAD");
    const engineCommit = git("rev-parse", "HEAD:engine");
    const manifest = buildManifest({ dir, version, channel, commit, engineCommit });
    if (build === "development") manifest.channel = "development";
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
    const written = manifest.channel;
    writeFileSync(join(dir, MANIFEST_FILE), bytes);
    console.log(`Wrote ${MANIFEST_FILE} for Remote Server ${version} (${written}).`);
    const pem = process.env.REMOTE_RELEASE_SIGNING_KEY;
    const mlPem = process.env.REMOTE_RELEASE_MLDSA65_SIGNING_KEY;
    const pins = expectedPins(written);
    if (written === "development") {
      console.log(`::notice::This is a development build (not main or dev), so the manifest is left unsigned. Remote won't treat it as installable.`);
    } else if (!!pem !== !!mlPem) {
      throw new Error("Both Ed25519 and ML-DSA-65 signing keys are required.");
    } else if (!pem && process.env.REMOTE_RELEASE_SIGN_LATER === "1" && (pins.ed || pins.ml)) {
      console.log(`The build job leaves the manifest unsigned. The sign job signs this same manifest.`);
    } else if (!pem) {
      console.log(`::warning::REMOTE_RELEASE_SIGNING_KEY isn't set, so the manifest is unsigned. Remote won't treat this build as installable.`);
    } else {
      // The keys must be the pins of this channel's own set, so the stable environment's keys never sign a dev and the
      // pre-release environment's keys never sign a stable release.
      const set = written === "stable" ? "stable" : "pre-release";
      writeFileSync(join(dir, RECORD_FILE), JSON.stringify(signRecord(bytes, pem, mlPem, pins), null, 2) + "\n");
      console.log(`Signed the manifest and verified both signatures with the ${set} key set.`);
    }
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
