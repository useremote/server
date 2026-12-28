// Settings for the Remote auth server: server.json in the data folder (server-config.ts), then the environment, which
// wins field by field.
//   REMOTE_ORIGIN         The address people open in the browser, e.g. https://remote.example.com.
//                         Passkeys are bound to its hostname. Default https://localhost:5173. With
//                         http://localhost:<port> the server has no certificate for localhost.
//   REMOTE_PORT           Port to listen on. Default: the origin's port, or 5173.
//   REMOTE_HOST           Interface to listen on. Default 127.0.0.1 (the chosen LAN address and 127.0.0.1 in lan mode).
//                         Anywhere but loopback the server answers https only.
//   REMOTE_TRUST_PROXY    1 takes client addresses from X-Forwarded-For. Default: on in proxy mode, off otherwise.
//                         Refused unless the server listens on loopback only.
//   REMOTE_AUTH_FILE      Where the owner, passkeys and sessions are stored. Default: a per-user folder outside the
//                         checkout (see dataFile below), so deleting or replacing the dashboard keeps its data.
//   REMOTE_SESSION_HOURS  How long a sign-in lasts. Default 24.
//   REMOTE_UPDATE_REPO    The GitHub repository whose releases the update check reads. Default useremote/server.
//   REMOTE_UPDATE_TOKEN   A GitHub token that can read that repository's releases. Needed while it is private.
//   REMOTE_UPDATE_CHANNEL stable or dev: the release channel to follow until the owner picks one in
//                         Settings. Default: the build's own channel, or stable.
//   REMOTE_RELEASE_PUBLIC_KEY, REMOTE_RELEASE_MLDSA65_PUBLIC_KEY
//                         The stable key set's raw public keys (base64): stable releases are listed only when both
//                         verify. Default: the keys in packages/shared/releases.ts.
//   REMOTE_PRERELEASE_PUBLIC_KEY, REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY
//                         The pre-release key set, for Dev releases. Same default.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { authFilePath, dataDirOf, localhostOrigin, readSettings, resolveNetwork } from "./server-config.ts";
import { CHANNELS, PRERELEASE_MLDSA65_KEY, PRERELEASE_SIGNING_KEYS, RELEASE_MLDSA65_KEY, RELEASE_SIGNING_KEYS, isChannel, type BuildChannel, type Channel, type KeySet } from "@remote/shared/releases";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";

/** The build stamp `npm run build` writes (build.mjs). Without one, as in tests and `--serve`, this is a development build. */
function readBuild(): { version: string; channel: BuildChannel } {
  try {
    const raw = JSON.parse(readFileSync(join(root, "dist", "build-info.json"), "utf8")) as { version?: unknown; channel?: unknown };
    if (typeof raw.version === "string" && (isChannel(raw.channel) || raw.channel === "development")) return { version: raw.version, channel: raw.channel };
  } catch {}
  return { version: packageVersion, channel: "development" };
}
const build = readBuild();

function presetChannel(): Channel | undefined {
  const value = process.env.REMOTE_UPDATE_CHANNEL?.trim().toLowerCase();
  if (!value) return undefined;
  if (!isChannel(value)) throw new Error(`REMOTE_UPDATE_CHANNEL must be one of ${CHANNELS.join(", ")}.`);
  return value;
}
const authFile = authFilePath();
const settings = readSettings(dataDirOf(authFile)).settings;
const network = resolveNetwork(settings);
const origin = new URL(network.origin);

if (origin.protocol !== "https:" && origin.hostname !== "localhost") {
  throw new Error("REMOTE_ORIGIN must use https, except for http://localhost.");
}

/** The address in local mode: https once main.ts has its certificate, http until then and in the dev server. */
const atLocalhost = network.mode === "local" && !network.overridden.includes("REMOTE_ORIGIN");

export const config = {
  origin: atLocalhost ? localhostOrigin("http", network.port) : origin.origin,
  /** What `origin` is meant to be. */
  wantedOrigin: origin.origin,
  rpID: origin.hostname,
  rpName: "Remote",
  /** proxy mode: this computer also opens the dashboard at its local address, so a broken domain locks nobody out. */
  localOrigin: network.mode === "proxy" && network.host === "127.0.0.1" ? localhostOrigin("http", network.port) : null,
  port: network.port,
  host: network.host,
  /** More addresses the same server listens on (loopback in lan mode). */
  extraHosts: network.extraHosts,
  authFile,
  /** local, lan or proxy (server-config.ts). */
  mode: network.mode,
  /** Serve HTTPS with the data folder's self-signed certificate (lan mode, tls.ts). */
  tls: network.tls,
  /** Take client addresses from X-Forwarded-For (activity.ts clientAddress). */
  trustProxy: network.trustProxy,
  dist: join(root, "dist"),
  sessionMs: (Number(process.env.REMOTE_SESSION_HOURS) || 24) * 60 * 60 * 1000,
  /** How long a passkey prompt can stay open. */
  ceremonyMs: 5 * 60 * 1000,
  /** The version this dashboard is, from its build stamp or package.json. The update check compares releases with it. */
  version: build.version,
  /** What this build was made as: stable, dev or development (build.mjs). */
  buildChannel: build.channel,
  /** REMOTE_UPDATE_CHANNEL: the channel to follow until the owner picks one. */
  updateChannel: presetChannel(),
  updateRepo: process.env.REMOTE_UPDATE_REPO || "useremote/server",
  updateToken: process.env.REMOTE_UPDATE_TOKEN || process.env.GITHUB_TOKEN || "",
  sessionCookie: "__Host-remote_session",
  ceremonyCookie: "__Host-remote_ceremony",
};

/**
 * The release key sets' public pins, read from the environment each time (tests change it). A set's Ed25519 variable
 * replaces the whole built-in set, its ML-DSA-65 key included; without it the built-in set applies.
 */
export function releasePins(env: NodeJS.ProcessEnv = process.env): Record<KeySet, { ed: readonly string[]; ml?: string }> {
  const pins = (ed: string, ml: string, builtIn: readonly string[], builtInMl: string) =>
    env[ed] ? { ed: [env[ed]], ml: env[ml] || undefined } : { ed: builtIn, ml: env[ml] || builtInMl };
  return {
    stable: pins("REMOTE_RELEASE_PUBLIC_KEY", "REMOTE_RELEASE_MLDSA65_PUBLIC_KEY", RELEASE_SIGNING_KEYS, RELEASE_MLDSA65_KEY),
    prerelease: pins("REMOTE_PRERELEASE_PUBLIC_KEY", "REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY", PRERELEASE_SIGNING_KEYS, PRERELEASE_MLDSA65_KEY),
  };
}
