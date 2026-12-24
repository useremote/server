// Release checks shared by the dashboard's server and page.
// No imports and no DOM, so the Node server and the browser can both use it.
//
// A release (v1.2.3) has one file, the Remote Server installer, whose name is the same in every release. It counts only
// when it is installable: published, with a tag that is exactly its version, and with one signed record in its notes
// (recordIn). The record holds the release manifest's exact text and its Ed25519 and ML-DSA-65 signatures. The manifest
// names the same product, channel and version and gives the installer's size and SHA-256. The ML-DSA-65 signature is required when its public key is
// configured (update-trust.ts).
//
// Two key sets sign releases (keySetFor): the stable set signs stable releases only, from main, and the pre-release set
// signs Dev releases, from dev. A manifest is accepted only when the key set of its own
// channel signed it, so a pre-release key can never produce a stable release. A copy with no pre-release keys never
// accepts Dev releases. See docs/releases.md#signing-keys.
// The Remote Server app independently verifies the signed manifest and the downloaded bytes before installation
// (crates/update).
//
// Release channels. The app follows its build's own channel, the dashboard whichever its owner picks:
//   stable        main          1.2.3                      accepts stable
//   dev           dev           1.2.3-dev.N (prerelease)   accepts dev and stable
// The newest version among the accepted channels wins. A build made from any other branch is "development" and is
// never offered updates. crates/update/src/channel.rs keeps the same rules for the app.

export const CHANNELS = ["stable", "dev"] as const;
export type Channel = (typeof CHANNELS)[number];
/** The manifest's `product`, which crates/update checks too. Remote Connect's releases name another one. */
export const PRODUCT = "remote-server";

export const releaseTag = (version: string) => `v${version}`;
/** The one file of a release. It has the same name in every release, so a link to the newest one always works. */
export const INSTALLER = "Remote-Server-Setup-x64.exe";
/** The version a tag names, or null when the tag is anything but "v" and a canonical version. */
export function versionOfTag(tag: string): string | null {
  const version = tag.slice(1);
  return tag.startsWith("v") && isCanonicalVersion(version) ? version : null;
}

/** What a build was made as. Development builds (local, or another branch) take no published updates. */
export type BuildChannel = Channel | "development";

export const isChannel = (value: unknown): value is Channel => typeof value === "string" && (CHANNELS as readonly string[]).includes(value);

/** Names and one-line descriptions for the channel picker. */
export const CHANNEL_INFO: Record<BuildChannel, { label: string; description: string }> = {
  stable: { label: "Stable", description: "Tested releases from main. Recommended." },
  dev: { label: "Dev", description: "Upcoming features from dev, and stable releases when they are newer." },
  development: { label: "Development", description: "Built locally or from another branch. Takes no published updates." },
};

/** "Remote 1.4.0 (Dev)". */
export const buildLabel = (version: string, channel: BuildChannel) => `Remote ${version} (${CHANNEL_INFO[channel].label})`;

/** The channel a branch releases to. Anything but main and dev is a development build. */
export function channelForBranch(branch: string): BuildChannel {
  return branch === "main" ? "stable" : branch === "dev" ? "dev" : "development";
}

/** The channel a release version belongs to: no pre-release part is stable, "dev.N" is Dev. */
export function channelOfVersion(version: string): Channel | null {
  const v = isCanonicalVersion(version) ? parseVersion(version) : null;
  if (!v) return null;
  if (!v[3]) return "stable";
  return /^dev\.(0|[1-9]\d{0,8})$/.test(v[3]) ? "dev" : null;
}

/** The release channels a selected channel takes: each channel also takes every more stable one. */
export function acceptedChannels(selected: Channel): Channel[] {
  return CHANNELS.slice(0, CHANNELS.indexOf(selected) + 1);
}

export const acceptsChannel = (selected: Channel, release: Channel) => acceptedChannels(selected).includes(release);

/**
 * The version a build of `base` (tauri.conf.json's plain 1.2.3) carries on a channel: Dev builds
 * add their pre-release number (1.2.3-dev.7), stable and development builds keep the plain version. Throws when the
 * channel and the pre-release number don't go together, so no build is stamped with a version of another channel.
 */
export function stampVersion(base: string, channel: BuildChannel, prerelease?: string | number): string {
  if (!isCanonicalVersion(base) || base.includes("-")) throw new Error(`${base} isn't a plain release version.`);
  const n = prerelease === undefined || prerelease === "" ? undefined : String(prerelease);
  if (channel === "dev") {
    if (!n || !/^(0|[1-9]\d{0,8})$/.test(n)) throw new Error(`A ${channel} build needs a pre-release number.`);
    return `${base}-${channel}.${n}`;
  }
  if (channel !== "stable" && channel !== "development") throw new Error(`Unknown channel ${String(channel)}.`);
  if (n) throw new Error(`A ${channel} build has no pre-release number.`);
  return base;
}

/** The channel a build follows by default: its own, or stable for a development build. */
export const defaultChannel = (build: BuildChannel): Channel => (build === "development" ? "stable" : build);

/** The line of the release notes that holds the signed record (release.yml): standard base64 between these two. */
export const RECORD_PREFIX = "<!-- remote-release-record:";
export const RECORD_SUFFIX = " -->";
/** May appear in release notes only once, in that line. Case doesn't matter. */
export const RECORD_MARK = "remote-release-record";
/** The largest record read, in bytes. One with a manifest of one file and both signatures is about 6 KB. */
export const RECORD_MAX_BYTES = 64 * 1024;

const marks = (text: string) => text.match(new RegExp(RECORD_MARK, "gi"))?.length ?? 0;
const DAMAGED = "The signed record in the release notes is damaged.";

/**
 * The signed record's text in a release's notes, before any signature check. There must be exactly one, alone on its
 * line and in full. Markdown means nothing here: a record in a code block counts like any other. crates/update keeps the
 * same rules (record_in), and both are tested against protocol/release-notes.json.
 */
export function recordIn(notes: string): { record: string } | { error: string } {
  const found = marks(notes);
  if (!found) return { error: "The release notes have no signed record." };
  if (found > 1) return { error: "The release notes have more than one signed record." };
  const line = notes.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)).find((l) => l.startsWith(RECORD_PREFIX) && l.endsWith(RECORD_SUFFIX));
  if (line === undefined) return { error: DAMAGED };
  const text = line.slice(RECORD_PREFIX.length, -RECORD_SUFFIX.length);
  const large = { error: "The signed record in the release notes is too large." };
  if (text.length > Math.ceil(RECORD_MAX_BYTES / 3) * 4) return large;
  try {
    const bytes = atob(text);
    // atob takes spaces, missing padding and leftover bits. A record has none of them.
    if (!bytes || btoa(bytes) !== text) return { error: DAMAGED };
    if (bytes.length > RECORD_MAX_BYTES) return large;
    return { record: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0))) };
  } catch {
    return { error: DAMAGED };
  }
}

/** Release notes as people see them, without the line of the signed record. */
export const withoutRecord = (notes: string) => notes.split("\n").filter((line) => !marks(line)).join("\n").trimEnd();

/** A signed record. Both signatures are base64, over SIGNATURE_CONTEXT and `manifest`. */
export interface ReleaseRecord {
  manifest: string;
  ed25519: string;
  mldsa65?: string;
}

/** Signed bytes are this prefix followed by the manifest's exact bytes, so a signature can't be reused for anything else. */
export const SIGNATURE_CONTEXT = "remote-release-manifest-v1\n";
/**
 * The public halves of the release signing keys (raw, base64): Ed25519 and ML-DSA-65 for each set. The dashboard trusts
 * these unless its environment names others. The desktop apps embed the same keys from the repository variables at
 * build time. The private halves are only in GitHub's release environments (docs/releases.md#signing-keys).
 */
export const RELEASE_SIGNING_KEYS: readonly string[] = ["LaKuzDyDTnGHkgS5A+DFiHWhbv4dIZh1QMpi8dtYQ3M="];
export const RELEASE_MLDSA65_KEY = "qMV5DcKK9WovXaszkYlUzKJk1lTAuLl+saAOAbEDDCN6ukyw9IK6M1P67xxnljkKqe6XksSHid2PXaeXmQ1BcX0yuRjQDaqCbUA7kXYujr4jMTxFszbv7nyT1IshWQl1ek03sGYy3uJM4OFGZDk2MkygbIvxCWgWo+dhjkrzywZudP8O4SI6JgG7oT2FK5t2/7weA+Eq4tfQkaaQ/QH8eRUR/jCBhLnrJj08WGRgjI4+0vs+ukqIFN8aRUbK1zemopNiQXL0b4pEUtLzrFtuv8Fmf6lqzQDd5WnAeDpiN7Wf2pP04FHEfubTJiajxIKGCSQFZYjMH2DWfvfuG6KCIWgjpk3sRz7w9OgsV6+b/F/7FtwfdJ1g4RtwFSVALr3GLVdfvfqITD8bYBplpWM5+t6PvrWc3xZtMObyGhnYWocF6FwckxriTf7QCTnyb3LvznZd6B48cXukeXWvytZBp5eW4b7lqcIDHjg8kr/WKPxhVJAlDN5UxjwGJmyjdhVRXecW3cdYLMkWjMQ6ys1jDaKN0HI8Rd56K60eE/8pKzAS6nC0vroBfIgAvlsSfegcgzN1YplYI2U68JKV54g7RQ2gFbTcKrI1tkxMW3pKMUrOr0XcOTyGawvbyBl8vu03iWwL6m2RWN76yQ1F2AZ9OX+cAud1X9p0eqU5gItyBJh8gDtiAORWvlDVCK2UIJaBK4u5wva75nZJDBf6AfafFbEpJjrj1J+MiLRyd/mriNRxkaF1LoYIkYkcgLmNndkKeGiCm1DRSdi9mOhvB0/rxqlLpUOca3vqQJAgn20qLSWbMqclTSvmERNI2AiMqwAPSIF9dGB7RgHAjoLrsvzR1YuT2eV+EgTorFGfaxq13kBx4lD7sSNhH7fUZqqMPaeO0SEXGmLvESeCGO9jNAWNuWiziNqcUScNvnGMF80yBy5gfJhY3lWoxEC8amn9X6dZQP0gshgoOTP0dbWP5OTEUjRr3jpPRSSrXqWODhJjadMn0KOg2/S4b2JziZRCJLiMSNCakBYcRTTuUGCaXZSPBdCTTqyznBIFFLxr9Tmd1+ywrqfUElf7mQ6ytO15O7sBbQu1hbtllOjQDhGWuLBh08gfkfXFoknTkijcodrizw84m0wry/0pvY6iIC1BNVt1xRlp7b8M3n5Brc5H+l28tVHtZgdDX/goa4wOa45i1q6/L3jiDJK3JQ+oljE4uBjd5+wjX8WRnJ3jkiqYgLzymJUjqSIdUmKBhcwEsigoJUAeuQ6s5XZq95yYUjv80w9OiK1BgAFCFATQ/GD+hBDDQ9xmMMMGnRHNeLz6uKCNmYEgPGMB9TWy3DJTRwzgmynaih0wSGgPVgFaAshjo07WPM+PGcCmy2u2lX9AHLb56pLLJ3YtBYIE0kHVyAsJkEUCY1k9uQXkbgHFD7WKlPXXwZLIjOozwsHVQHdV8xIKtgPWF3ODFiBxzC1PBEfj6nhYyxXqe4eoXAIOB6zvIALaR6OPJy6MrtIRw/uZF7DE6cb0darCZ+RcdZqouwoxNw3lCWJ8BE3XSLdmqVjKar5H3jDvEj5L7mXNRUESEHtd2gzr0ySZeOSUMgVFbZfptTuG25pWLI9994g3n0ynL00W/TLOdhx3dhv6lvexLdPkqkGaqZSsA501hF+v0wTHG8g6tXVfIx/i5Exeh4XVwBtFVFEaQHtK6WFzXcq5W+dnjZryd7ym/+bfdciUrCTGHNifHYoA0owuhh7mJ8JfkjeZwwJjwPjA5duNIDfUPbb1q/GPaxsgU2uY6o2DFPfHal4hinM/ygvXJ6LGQn+y+LGTxs/widgsDUbTFtmAbXeBaZZ3Uz9v5zSAnVRRNtgxhM1H11mnB7i3mjOmBO6pk7oa1zFXvQNxsEDL+CGAg5I6og1K+XfHSRNdTCG81zPKUOCIM2015jNa82lYHNtKTQWxOf7cdnMiqL/X4Ht1pYrpwX7ZkzSi4/yK4uqwLtjZyWEeRkfoEvfjUqBKaoOFPXIS2BZ5mXg+bLtPKrKBjaqkYXcDfd9ciOMPHGUQaik9v8sGUcY3rhsbUG45jZUir9F1Xf+NXLBM6s9JdmzjS0R2CTV3hAI1rJ1bajVX63Y+Y1APDDLPge38cERQ4WGl2AthRMLBNP14MNx8k9YnAblanKZIIYbc6jl0vMAdebC5ReksMTT2Av4X4GXjGuvtXb1X51wihQkZwLIFu4f4mpc8x292Elw4JrJZWwEbIG3DEuwPJxwSvBinPcjyTlPltz26nWRhM5o5D1NA7nuGvMoub/0spVxt2VUAW7qPYUWEJgPuk5g4hUZ8jm0+LCg+ETJ8p5HtQayieq8fnjvAkoRWqU2NESD+XEgWCUsrzIgnmbPl1K+46gaIBNfnfPLbvWvD8QNMuS1Gq/cqHAiH59KxvtwavBWIiALmARmjy4FbJ00o5G48t/Y3z2QLQcc0rr41iQQujQj2NKrBWtMvCiWOhKrcM4YmZamr6g+tjQNODvGtUmgvCivH1XHwUgM+Va4pbdz/yNodcP5BkOM9AQr6JbF/n0r3JQI5XjY4pnqgZmYb3/3yyXZCmh0qBQR+xO5idiEr3bEEIL4nKw5Rfjc5d2U=";
/** The pre-release set, for Dev releases. */
export const PRERELEASE_SIGNING_KEYS: readonly string[] = ["THGHQ4dwu73OLqy1j8xiJjrcUAF8JGAvmjVHVWBEudw="];
export const PRERELEASE_MLDSA65_KEY = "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";

/** Which key set signs a channel's releases. */
export type KeySet = "stable" | "prerelease";
export const KEY_SETS: readonly KeySet[] = ["stable", "prerelease"];
export const keySetFor = (channel: Channel): KeySet => (channel === "stable" ? "stable" : "prerelease");
/**
 * The version of the link between Remote Connect and the dashboard (/api/host). Raise it in both repositories
 * (protocol/) when either side changes it incompatibly. Each release manifest records its protocol, and the dashboard sends its own when
 * a host connects, so a host app installs only releases its dashboard can serve.
 */
export const BRIDGE_PROTOCOL = 1;

export interface ReleaseFile {
  name: string;
  size: number;
  /** Lowercase hex. */
  sha256: string;
}

export interface Release {
  version: string;
  name: string;
  /** The release notes from GitHub, in Markdown, without the signed record. */
  notes: string;
  url: string;
  publishedAt: string;
  /** True when the manifest's signature matched a trusted key. False when it couldn't be checked. */
  verified?: boolean;
  /** The app's installer, from the manifest. */
  installer?: ReleaseFile;
  /** The release channel, from the signed manifest. */
  channel?: Channel;
}

export interface ReleaseCheck {
  current: string;
  /** The channel whose releases were checked: the owner's choice. */
  channel?: Channel;
  /** What the running build was made as. */
  buildChannel?: BuildChannel;
  /** When GitHub was last asked, in milliseconds since 1970. Missing when no check has finished. */
  checkedAt?: number;
  /** Installable releases newer than `current`, newest first. Empty when up to date. */
  releases: Release[];
  /** Why the check failed, such as a private repository. The update button then shows this. */
  error?: string;
  /** Why the listed releases can't be installed here, such as no trusted signing key. Install stays off while set. */
  blocked?: string;
}

/** What to tell people when GitHub refuses the check. It answers 404 for a private repository it can't read. */
export function checkFailure(repo: string, status: number, hasToken: boolean, tokenSetting: string) {
  if (status === 404 && !hasToken) return `The GitHub repository ${repo} is private, so Remote can't read its releases. Set ${tokenSetting} to a token that can read it.`;
  if (status === 404) return `GitHub couldn't find ${repo}, or the token in ${tokenSetting} can't read it.`;
  if (status === 401) return `GitHub didn't accept the token in ${tokenSetting}.`;
  if (status === 403 || status === 429) return "GitHub is limiting requests right now. Remote tries again in a few minutes.";
  return `GitHub answered ${status} for ${repo}.`;
}

/** The fields of GitHub's release object that the check reads. */
export interface GitHubRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
  assets?: GitHubAsset[];
}

export interface GitHubAsset {
  name: string;
  size: number;
  /** The API address of the asset, which serves its bytes with Accept: application/octet-stream. */
  url: string;
  /** "sha256:<hex>", which GitHub computes for uploads since 2025. Missing on older assets. */
  digest?: string | null;
}

export type Version = [major: number, minor: number, patch: number, pre: string];

/** Reads 1.2.3 or 1.2.3-dev.1. */
export function parseVersion(tag: string): Version | null {
  const m = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?$/.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ""] : null;
}

/** Semantic version order: dev.10 is newer than dev.9, and a pre-release sorts before the release it leads up to. */
export function compareVersions(a: Version, b: Version) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  if (a[3] === b[3]) return 0;
  if (!a[3]) return 1;
  if (!b[3]) return -1;
  const x = a[3].split("."), y = b[3].split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i]!, q = y[i]!;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    // Numeric identifiers compare as numbers and sort before alphanumeric ones.
    if (pn && qn) return p.length !== q.length ? p.length - q.length : p < q ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.length - y.length;
}

// ---------- installable releases ----------

// The canonical version grammar, the same as canonical_version in crates/update/src/channel.rs: major.minor.patch, each
// 0 or a number of up to 9 digits without a leading zero, then optionally "-" and dot-separated identifiers. A numeric
// identifier follows the same rule; any other is letters, digits and "-". 01.2.3, 1.2.3-dev.01 and 1.2.3- are refused.
const NUMBER = "(?:0|[1-9]\\d{0,8})";
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const CANONICAL = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${IDENTIFIER}(?:\\.${IDENTIFIER})*)?$`);

/** Whether `version` (without a leading v) is written in the canonical grammar. */
export const isCanonicalVersion = (version: string) => CANONICAL.test(version);

/** The signed release manifest, written by .github/release-manifest.mjs. */
export interface ReleaseManifest {
  schema: 1;
  product: typeof PRODUCT;
  channel: string;
  version: string;
  /** The source commit the release was built from. */
  commit: string;
  engineCommit: string;
  /** BRIDGE_PROTOCOL of the release. Manifests from before this field speak protocol 1. */
  protocol?: number;
  files: ReleaseFile[];
}

const hex = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);
const fileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Reads a release's manifest and checks every field. Returns why it's unusable instead of throwing. */
export function parseManifest(text: string): ReleaseManifest | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return "The release manifest isn't valid JSON.";
  }
  const m = raw as Partial<ReleaseManifest> | null;
  if (!m || typeof m !== "object" || m.schema !== 1) return "The release manifest has an unknown format.";
  if (m.product !== PRODUCT) return "The release manifest is for another product.";
  if (typeof m.channel !== "string" || typeof m.version !== "string" || !isCanonicalVersion(m.version)) return "The release manifest has no valid channel and version.";
  if (typeof m.commit !== "string" || !hex(40).test(m.commit) || typeof m.engineCommit !== "string" || !hex(40).test(m.engineCommit)) return "The release manifest has no valid commits.";
  if (m.protocol !== undefined && (!Number.isSafeInteger(m.protocol) || m.protocol < 1)) return "The release manifest has no valid protocol.";
  if (!Array.isArray(m.files) || m.files.length !== 1) return "The release manifest doesn't list exactly one file.";
  for (const f of m.files as Partial<ReleaseFile>[]) {
    if (!f || typeof f.name !== "string" || !fileName.test(f.name)) return "The release manifest lists a file with an invalid name.";
    if (typeof f.sha256 !== "string" || !hex(64).test(f.sha256) || !Number.isSafeInteger(f.size) || (f.size as number) <= 0) return `The release manifest has no valid size and checksum for ${f.name}.`;
  }
  return m as ReleaseManifest;
}

/** Checks a verified manifest against the GitHub release it came with. Returns why they disagree, or "". */
export function manifestMismatch(manifest: ReleaseManifest, release: GitHubRelease): string {
  if (versionOfTag(release.tag_name) !== manifest.version) return `The manifest is for ${manifest.version}, but the release is tagged ${release.tag_name}.`;
  const mismatch = channelMismatch(manifest.channel, manifest.version, release.prerelease);
  if (mismatch) return mismatch;
  const [f] = manifest.files;
  if (f?.name !== INSTALLER) return "The manifest names no installer of this app.";
  const [asset, ...others] = release.assets?.filter((a) => a.name === f.name) ?? [];
  if (!asset || others.length) return `The release doesn't have exactly one ${f.name}.`;
  if (asset.size !== f.size) return `${f.name} on GitHub isn't the size the manifest gives.`;
  // GitHub's own digest must agree too. The app checks the installer again after download.
  if (asset.digest?.toLowerCase() !== `sha256:${f.sha256}`) return `${f.name} on GitHub doesn't match the manifest's checksum.`;
  return "";
}

/**
 * Why a signed channel and version disagree, or "". The suffix is part of the signed version, so a signed dev can't be
 * relabelled stable (or the other way round), and GitHub's pre-release flag must say the same.
 */
export function channelMismatch(channel: unknown, version: string, prerelease?: boolean): string {
  if (!isChannel(channel)) return `The manifest is for the ${String(channel)} channel, which no copy of Remote takes.`;
  if (channelOfVersion(version) !== channel) return `The manifest says ${channel}, but ${version} isn't a ${channel} version.`;
  if (prerelease !== undefined && prerelease !== (channel !== "stable")) return `${version} is marked as ${prerelease ? "a pre-release" : "a full release"} on GitHub, which doesn't match the ${channel} channel.`;
  return "";
}

/** A release that may be installable. Its signed record is still unchecked. */
export interface Candidate {
  release: GitHubRelease;
  version: string;
}

/**
 * Published releases newer than `current` from the channels `selected` takes, newest first. A release's channel comes from its version, and GitHub's pre-release
 * flag must agree with it (stable is never a pre-release, Dev always is).
 */
export function installableCandidates(current: string, list: GitHubRelease[], selected: Channel = "stable"): Candidate[] {
  const now = parseVersion(current);
  if (!now) return [];
  const out: { v: Version; c: Candidate }[] = [];
  for (const r of list) {
    if (r.draft) continue;
    const version = versionOfTag(r.tag_name);
    const v = version && parseVersion(version);
    const channel = version && channelOfVersion(version);
    if (!v || !channel || !acceptsChannel(selected, channel) || r.prerelease !== (channel !== "stable") || compareVersions(v, now) <= 0) continue;
    out.push({ v, c: { release: r, version } });
  }
  return out.sort((a, b) => compareVersions(b.v, a.v)).map((x) => x.c);
}

export function toRelease(c: Candidate, manifest: ReleaseManifest): Release {
  return {
    version: c.version,
    name: c.release.name?.trim() || c.release.tag_name,
    notes: withoutRecord(c.release.body ?? ""),
    url: c.release.html_url,
    publishedAt: c.release.published_at ?? "",
    verified: true,
    installer: manifest.files[0],
    ...(isChannel(manifest.channel) && { channel: manifest.channel }),
  };
}

/** Only the checked repository's asset API. An installer is never fetched from anywhere else. */
export function isReleaseAsset(url: string, repo: string) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host === "api.github.com" && !u.username && !u.password && !u.hash && !u.search && /^\d+$/.test(u.pathname.slice(`/repos/${repo}/releases/assets/`.length)) && u.pathname.toLowerCase().startsWith(`/repos/${repo.toLowerCase()}/releases/assets/`);
  } catch {
    return false;
  }
}

// ---------- release notes ----------
// GitHub release bodies are Markdown. Only the parts release notes use are kept: headings,
// paragraphs, bullet lists and inline code. Everything is plain text, never HTML.

export type Inline = { text: string; code?: boolean };
export type NoteBlock = { kind: "heading"; text: Inline[] } | { kind: "paragraph"; text: Inline[] } | { kind: "list"; items: Inline[][] };

/** Removes tags until none is left, so taking one out can't leave another behind. */
function withoutTags(text: string): string {
  for (;;) {
    const next = text.replace(/<[^<>]+>/g, "");
    if (next === text) return text;
    text = next;
  }
}

function inline(source: string): Inline[] {
  const plain = (s: string) =>
    withoutTags(s
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|\W)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/g, "$1$2"));
  return source
    .split(/(`[^`]+`)/)
    .filter(Boolean)
    .map((part) => (part.length > 2 && part.startsWith("`") && part.endsWith("`") ? { text: part.slice(1, -1), code: true } : { text: plain(part) }))
    .filter((p) => p.text);
}

export function parseNotes(markdown: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] | null = null;
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", text: inline(paragraph.join(" ")) });
    if (list?.length) blocks.push({ kind: "list", items: list.map(inline) });
    paragraph = [];
    list = null;
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^[-*+]\s+(.*)$/.exec(line) ?? /^\d+[.)]\s+(.*)$/.exec(line);
    if (!line || /^(-{3,}|\*{3,}|_{3,})$/.test(line) || line.startsWith("<!--")) flush();
    else if (heading) {
      flush();
      blocks.push({ kind: "heading", text: inline(heading[1]!) });
    } else if (item) {
      if (paragraph.length) flush();
      (list ??= []).push(item[1]!);
    } else if (list && /^\s{2,}/.test(raw)) list[list.length - 1] += ` ${line}`;
    else {
      if (list) flush();
      paragraph.push(line);
    }
  }
  flush();
  return blocks.filter((b) => (b.kind === "list" ? b.items.length : b.text.length));
}
