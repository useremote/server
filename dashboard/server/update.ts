// Update check: compares this dashboard's version with the installable releases on GitHub. Owner only (app.ts).
//   GET  /api/update          the installable releases newer than this version, newest first (empty when up to date)
//   POST /api/update/check    the same, asking GitHub again now (at most once every 15 seconds)
//   PUT  /api/update/channel  { channel: "stable" | "dev" }: the release channel to follow. Moving
//                             to a less stable channel needs a recent sign-in (requireStepUp); a more stable one doesn't.
// The channel is kept in auth.json. Stable follows stable releases. Dev follows both release channels (packages/shared/releases.ts). Only newer versions are listed: choosing a more stable channel never offers an
// older release, so the dashboard stays on its version until that channel has a newer one. A development build (not
// made from a release branch or tag) is never offered updates.
// The dashboard runs from its own deployment and cannot replace itself, so there is no install route.
// `blocked` on a check says so.
// Cache successful checks for 30 minutes and failures for 5 minutes. The next request after expiry
// checks GitHub again. A failed check reports no releases and explains why.
//
// The dashboard ships in Remote Server, so its releases are Remote Server's. A release is listed only when it has a signed
// record (packages/shared/releases.ts). With a trusted key, only releases whose signature, version, channel, installer
// size and checksum all agree
// are listed. Untrusted releases are excluded. Stable releases verify only against the stable key set and Dev releases only against the pre-release set (config.ts releasePins), so a pre-release key can't make a stable
// release. Without pre-release keys, Dev releases are never listed.
import { config, releasePins } from "./config.ts";
import type { IncomingMessage } from "node:http";
import { HttpError, cookies, jsonBody, send, type Routes } from "./http.ts";
import { administrator, load, requireStepUp, update } from "./store.ts";
import {
  CHANNELS,
  CHANNEL_INFO,
  channelOfVersion,
  defaultChannel,
  keySetFor,
  isChannel,
  type BuildChannel,
  type Channel,
  checkFailure,
  installableCandidates,
  isReleaseAsset,
  manifestMismatch,
  parseManifest,
  recordUrl,
  toRelease,
  type Candidate,
  type GitHubRelease,
  type Release,
  type ReleaseCheck,
  type ReleaseRecord,
} from "@remote/shared/releases";
import { releaseTrust, trustWarnings, verifyManifest, type ReleasePins, type ReleaseTrust } from "./update-trust.ts";

// Review L-4: a key set with an Ed25519 pin and no ML-DSA pin verifies without post-quantum protection. Say so at startup.
for (const warning of trustWarnings(releasePins())) console.warn(`Warning: ${warning}`);

/** The app this dashboard ships in. */
const APP = "server";

const FRESH_MS = 30 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MANUAL_MS = 15 * 1000;
/** How many of the newest candidates have their manifests read on each check. */
const READ_LIMIT = 5;

export const NO_KEY =
  "No release signing key is configured. Remote cannot verify new releases.";
export const DASHBOARD_INSTALL =
  "The dashboard runs from your own deployment, so it can't replace itself. Update the deployment to the new release tag and restart the dashboard server.";

export const DEVELOPMENT_BUILD =
  "This is a development build, which takes no published updates. Deploy a release tag to follow a channel.";

// Keyed by channel, so a check for one channel never answers for another (review A-5).
const cached = new Map<Channel, { at: number; ttl: number; check: ReleaseCheck }>();
const pending = new Map<Channel, Promise<ReleaseCheck>>();

function headers(accept: string): Record<string, string> {
  const h: Record<string, string> = { Accept: accept, "User-Agent": "Remote-dashboard", "X-GitHub-Api-Version": "2022-11-28" };
  if (config.updateToken) h.Authorization = `Bearer ${config.updateToken}`;
  return h;
}

async function fetchReleases(): Promise<GitHubRelease[]> {
  const res = await fetch(`https://api.github.com/repos/${config.updateRepo}/releases?per_page=100`, { headers: headers("application/vnd.github+json"), signal: AbortSignal.timeout(10_000) });
  // GitHub answers 404 for a private repository without a token that can read it.
  if (!res.ok) throw new Error(checkFailure(config.updateRepo, res.status, !!config.updateToken, "REMOTE_UPDATE_TOKEN on the dashboard server"));
  return (await res.json()) as GitHubRelease[];
}

/** A signed record is a manifest of one file and two signatures, far below this. */
const RECORD_LIMIT = 64 * 1024;

/** The text of the signed record of `tag`, refusing anything larger than a record can be. */
async function readRecord(tag: string): Promise<string> {
  const res = await fetch(recordUrl(config.updateRepo, tag), { headers: headers("application/vnd.github.raw+json"), signal: AbortSignal.timeout(10_000) });
  if (!res.ok || !res.body) throw new Error(`GitHub answered ${res.status} for the signed record of ${tag}.`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > RECORD_LIMIT) throw new Error(`The signed record of ${tag} is larger than expected.`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The candidate as a verified release, or why it isn't one. */
export async function verifyCandidate(c: Candidate, trust: ReleaseTrust, read = readRecord): Promise<Release | string> {
  if (c.release.html_url !== "https://github.com/" + config.updateRepo + "/releases/tag/" + c.release.tag_name) return "Unexpected release origin.";
  // The key set comes from the channel the version names, and the signed manifest must name a channel of the same set.
  const channel = channelOfVersion(c.version);
  if (!channel) return `${c.version} belongs to no release channel.`;
  const set = keySetFor(channel);
  const keys = trust[set];
  if (!keys.length) return `No ${set} release key is configured, so ${channel} releases aren't accepted.`;
  let record: Partial<ReleaseRecord> | null;
  try {
    record = JSON.parse(await read(c.release.tag_name)) as typeof record;
  } catch (e) {
    return e instanceof SyntaxError ? `The signed record of ${c.version} isn't valid JSON.` : e instanceof Error ? e.message : String(e);
  }
  const { manifest: text, ed25519, mldsa65 } = record ?? {};
  if (typeof text !== "string" || typeof ed25519 !== "string" || (mldsa65 !== undefined && typeof mldsa65 !== "string")) return `The signed record of ${c.version} has an unknown format.`;
  if (!verifyManifest(Buffer.from(text, "utf8"), ed25519, keys, mldsa65)) return `The signature of ${c.version} doesn't match a trusted key.`;
  const manifest = parseManifest(text, APP);
  if (typeof manifest === "string") return manifest;
  if (!isChannel(manifest.channel) || keySetFor(manifest.channel) !== set) return `The ${String(manifest.channel)} manifest of ${c.version} isn't signed by the ${set} key set.`;
  if (!c.release.assets?.every(asset => isReleaseAsset(asset.url, config.updateRepo))) return "Unexpected asset origin.";
  if (manifest.files[0]!.size > 256 * 1024 * 1024) return "The installer is larger than expected.";
  return manifestMismatch(APP, manifest, c.release) || toRelease(c, manifest);
}

/** The channel the owner follows: their choice, then REMOTE_UPDATE_CHANNEL, then the build's own (stable for development). */
export function selectedChannel(stored = load().updateChannel): Channel {
  return channelFrom(stored);
}

const channelFrom = (stored: unknown): Channel => (isChannel(stored) ? stored : config.updateChannel ?? defaultChannel(config.buildChannel));

/** Builds a check from GitHub's release list. Exported for tests, which pass their own list and reader. */
export async function buildCheck(current: string, list: GitHubRelease[], pins: ReleasePins = releasePins(), read = readRecord, channel: Channel = "stable", buildChannel: BuildChannel = "stable"): Promise<ReleaseCheck> {
  const base = { current, channel, buildChannel, checkedAt: Date.now() };
  if (buildChannel === "development") return { ...base, releases: [], blocked: DEVELOPMENT_BUILD };
  const trust = releaseTrust(pins);
  if (!trust.stable.length && !trust.prerelease.length) return { ...base, releases: [], blocked: NO_KEY };
  // Releases of a channel whose key set isn't configured are left out without reading them.
  const candidates = installableCandidates(APP, current, list, channel).filter((c) => trust[keySetFor(channelOfVersion(c.version)!)].length).slice(0, READ_LIMIT);
  const releases: Release[] = [];
  for (const c of candidates) {
    const result = await verifyCandidate(c, trust, read).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (typeof result === "string") console.warn(`Skipped release ${c.version}: ${result}`);
    else releases.push(result);
  }
  return { ...base, releases, blocked: DASHBOARD_INSTALL };
}

/** Exported for tests, which pass their own list. */
export async function runCheck(channel: Channel, list: () => Promise<GitHubRelease[]> = fetchReleases, buildChannel: BuildChannel = config.buildChannel): Promise<ReleaseCheck> {
  let entry: { at: number; ttl: number; check: ReleaseCheck };
  try {
    const releases = buildChannel === "development" ? [] : await list();
    const check = await buildCheck(config.version, releases, undefined, undefined, channel, buildChannel);
    entry = { at: Date.now(), ttl: FRESH_MS, check };
  } catch (e) {
    const error = e instanceof Error && e.name !== "TimeoutError" && !(e instanceof TypeError) ? e.message : "Couldn't reach GitHub to check for updates.";
    console.warn(`Update check failed: ${error}`);
    entry = { at: Date.now(), ttl: RETRY_MS, check: { current: config.version, channel, buildChannel, checkedAt: Date.now(), releases: [], error } };
  }
  cached.set(channel, entry);
  return entry.check;
}

/**
 * The cached check for the selected channel, or a new one when it has expired or `force` asks and the last one is
 * old enough. Concurrent callers for the same channel share one request; a check for another channel never answers.
 */
export async function checkForUpdates(force = false, run: (channel: Channel) => Promise<ReleaseCheck> = runCheck, channel: Channel = selectedChannel()): Promise<ReleaseCheck> {
  const hit = cached.get(channel);
  if (hit && Date.now() - hit.at < (force ? MANUAL_MS : hit.ttl)) return hit.check;
  let request = pending.get(channel);
  if (!request) {
    request = run(channel).finally(() => pending.delete(channel));
    pending.set(channel, request);
  }
  return request;
}

/** Forgets every cached and pending check. For tests. */
export function resetUpdateChecks() {
  cached.clear();
  pending.clear();
}

/** Update checks are for the Owner and Admins. app.ts routes them only to administrators; each handler checks again. */
function requireAdministrator(req: IncomingMessage) {
  if (!administrator(load(), cookies(req)[config.sessionCookie])) throw new HttpError(404, "Not found.");
}

export const updateRoutes: Routes = {
  "GET /api/update": async (req, res) => {
    requireAdministrator(req);
    send(res, 200, await checkForUpdates());
  },

  "POST /api/update/check": async (req, res) => {
    requireAdministrator(req);
    send(res, 200, await checkForUpdates(true));
  },

  "PUT /api/update/channel": async (req, res) => {
    const { channel } = await jsonBody<{ channel: Channel }>(req);
    requireAdministrator(req);
    if (!isChannel(channel)) throw new HttpError(400, "Choose Stable or Dev.");
    update((data) => {
      if (!administrator(data, cookies(req)[config.sessionCookie])) throw new HttpError(403, "Only admins can change the update channel.");
      // Following a less stable channel widens what this dashboard offers, so it needs a recent sign-in, like the
      // other widening actions. Moving to a more stable channel is always free (review I-1).
      if (CHANNELS.indexOf(channel) > CHANNELS.indexOf(channelFrom(data.updateChannel))) requireStepUp(data, cookies(req)[config.sessionCookie]);
      data.updateChannel = channel;
    });
    console.log(`Update channel set to ${CHANNEL_INFO[channel].label}.`);
    send(res, 200, await checkForUpdates());
  },
};
