// server.json: how Remote Server is reached and run, beside auth.json in the data folder. Written by the remote-server
// CLI (cli/) and the Remote Server app, read by config.ts when the dashboard starts. Environment variables
// still win over it, field by field (docs/configuration.md).
//
// - mode "local": this computer only, https://localhost:<port> on 127.0.0.1 (localhost-certificate.ts).
// - mode "lan": HTTPS with a self-signed certificate (tls.ts), listening on the chosen LAN address and on loopback only,
//   origin https://<LAN address>:<port>. Hosts pin the certificate when they pair.
// - mode "proxy": the user's own reverse proxy, Tailscale Serve or Cloudflare Tunnel in front, publicUrl as the origin,
//   listening on 127.0.0.1 and trusting the proxy's X-Forwarded-For.
//
// In every mode this computer opens https://localhost:<port>, and the same port takes plain http from this computer for
// proxies, tunnels and Remote Connect here (one-port.ts).
//
// The file is validated strictly: an unknown key or a wrong value refuses to start, with a message naming it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isIPv4 } from "node:net";

export const MODES = ["local", "lan", "proxy"] as const;
export type Mode = (typeof MODES)[number];
export const SERVER_FILE = "server.json";
export const SETTINGS_SCHEMA = 1;
export const DEFAULT_PORT = 5173;
export const BACKUP_UNITS = ["hours", "days", "weeks"] as const;

export type ServerSettings = {
  schema: number;
  mode: Mode;
  port: number;
  /** proxy mode: the https address people open, such as https://remote.example.com. Empty otherwise. */
  publicUrl: string;
  /** lan mode: the IPv4 address in the dashboard's address. Empty picks this computer's main LAN address at start. */
  lanAddress: string;
  /** Take the client address from X-Forwarded-For. Only allowed in proxy mode. */
  trustProxy: boolean;
  /** Ignored. LAN discovery was removed; the field stays so existing files and older Remote Server apps still load. */
  discovery: boolean;
  startup: {
    /** Start Remote Server when the user signs in. */
    atSignIn: boolean;
    /** At sign-in, start the app in the notification area instead of opening its window. */
    minimized: boolean;
    /** Closing the app's window keeps it in the notification area. */
    keepRunningWhenClosed: boolean;
  };
  backups: {
    /** Enables automatic backups. The key keeps its original name for compatibility. */
    daily: boolean;
    /** Local time for backups scheduled in days or weeks. */
    hour: number;
    minute: number;
    every: number;
    unit: (typeof BACKUP_UNITS)[number];
    /** Automatic backups older than this many days are deleted. */
    keepDays: number;
  };
};

export class SettingsError extends Error {}

export function defaultSettings(mode: Mode = "local"): ServerSettings {
  return {
    schema: SETTINGS_SCHEMA,
    mode,
    port: DEFAULT_PORT,
    publicUrl: "",
    lanAddress: "",
    trustProxy: mode === "proxy",
    discovery: mode === "lan",
    startup: { atSignIn: false, minimized: true, keepRunningWhenClosed: true },
    backups: { daily: true, hour: 3, keepDays: 14, minute: 0, every: 1, unit: "days" },
  };
}

const TOP = ["schema", "mode", "port", "publicUrl", "lanAddress", "trustProxy", "discovery", "startup", "backups"];
const STARTUP = ["atSignIn", "minimized", "keepRunningWhenClosed"];
const BACKUPS = ["daily", "hour", "keepDays", "minute", "every", "unit"];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Checks a public URL: https, an origin with no path, query or credentials. Returns the origin or throws. */
export function checkPublicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SettingsError(`publicUrl "${value}" isn't a URL. Use the address people open, such as https://remote.example.com.`);
  }
  if (url.protocol !== "https:") throw new SettingsError("publicUrl must start with https://.");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
    throw new SettingsError("publicUrl must be only the address, such as https://remote.example.com, with no path.");
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new SettingsError("publicUrl must be an address other computers can reach, not localhost.");
  return url.origin;
}

/**
 * Validates parsed server.json. Missing keys take their defaults (for the file's mode); unknown keys and wrong values
 * are refused, so a typo never silently changes how the server is reached.
 */
export function validateSettings(raw: unknown): ServerSettings {
  if (!isObject(raw)) throw new SettingsError("server.json must hold a JSON object.");
  const problems: string[] = [];
  const unknown = (obj: Record<string, unknown>, allowed: string[], where: string) => {
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) problems.push(`unknown setting ${where}${key}`);
  };
  unknown(raw, TOP, "");
  const mode = raw.mode === undefined ? "local" : raw.mode;
  if (!MODES.includes(mode as Mode)) {
    problems.push(`mode must be one of ${MODES.join(", ")}`);
  }
  const s = defaultSettings(MODES.includes(mode as Mode) ? (mode as Mode) : "local");
  const bool = (value: unknown, name: string, fallback: boolean) => {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") problems.push(`${name} must be true or false`);
    return value === true;
  };
  const int = (value: unknown, name: string, min: number, max: number, fallback: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };
  if (raw.schema !== undefined && raw.schema !== SETTINGS_SCHEMA)
    problems.push(`schema ${String(raw.schema)} isn't one this version reads (${SETTINGS_SCHEMA}). Run the newer Remote Server again`);
  s.port = int(raw.port, "port", 1, 65535, s.port);
  if (raw.publicUrl !== undefined) {
    if (typeof raw.publicUrl !== "string") problems.push("publicUrl must be text");
    else if (raw.publicUrl) {
      try {
        s.publicUrl = checkPublicUrl(raw.publicUrl);
      } catch (e) {
        problems.push((e as Error).message.replace(/\.$/, ""));
      }
    }
  }
  if (raw.lanAddress !== undefined) {
    if (typeof raw.lanAddress !== "string" || (raw.lanAddress && !isIPv4(raw.lanAddress))) problems.push("lanAddress must be an IPv4 address such as 192.168.1.20, or empty");
    else if (raw.lanAddress && !isPrivateAddress(raw.lanAddress)) problems.push(`lanAddress can't be the public address ${raw.lanAddress}: choose one from your home network, or leave it empty`);
    else s.lanAddress = raw.lanAddress;
  }
  s.trustProxy = bool(raw.trustProxy, "trustProxy", s.trustProxy);
  s.discovery = bool(raw.discovery, "discovery", s.discovery);
  if (raw.startup !== undefined) {
    if (!isObject(raw.startup)) problems.push("startup must be an object");
    else {
      unknown(raw.startup, STARTUP, "startup.");
      s.startup.atSignIn = bool(raw.startup.atSignIn, "startup.atSignIn", s.startup.atSignIn);
      s.startup.minimized = bool(raw.startup.minimized, "startup.minimized", s.startup.minimized);
      s.startup.keepRunningWhenClosed = bool(raw.startup.keepRunningWhenClosed, "startup.keepRunningWhenClosed", s.startup.keepRunningWhenClosed);
    }
  }
  if (raw.backups !== undefined) {
    if (!isObject(raw.backups)) problems.push("backups must be an object");
    else {
      unknown(raw.backups, BACKUPS, "backups.");
      s.backups.daily = bool(raw.backups.daily, "backups.daily", s.backups.daily);
      s.backups.hour = int(raw.backups.hour, "backups.hour", 0, 23, s.backups.hour);
      s.backups.keepDays = int(raw.backups.keepDays, "backups.keepDays", 1, 365, s.backups.keepDays);
      const minute = int(raw.backups.minute, "backups.minute", 0, 59, 0);
      const every = int(raw.backups.every, "backups.every", 1, 365, 1);
      const unit = raw.backups.unit ?? "days";
      if (!BACKUP_UNITS.includes(unit as (typeof BACKUP_UNITS)[number]) || raw.backups.unit === null)
        problems.push("backups.unit must be hours, days or weeks");
      s.backups.unit = unit as (typeof BACKUP_UNITS)[number];
      s.backups.every = every;
      s.backups.minute = minute;
    }
  }
  if (s.mode === "proxy" && !s.publicUrl) problems.push("proxy mode needs publicUrl, the https address of your proxy or tunnel");
  if (s.mode !== "proxy" && s.trustProxy) problems.push("trustProxy only applies in proxy mode: anyone could fake their address otherwise");
  if (s.mode !== "lan" && s.lanAddress) problems.push("lanAddress only applies in lan mode");
  if (problems.length) throw new SettingsError(`server.json: ${problems.join("; ")}.`);
  return s;
}

/**
 * The account file, in the user's own data folder so it survives deleting the dashboard: %LOCALAPPDATA%\Remote\dashboard
 * on Windows, ~/Library/Application Support/Remote/dashboard on macOS, $XDG_DATA_HOME/remote/dashboard elsewhere.
 * REMOTE_AUTH_FILE replaces it. Tests that don't choose a file get a temporary one, never the real data.
 */
export function authFilePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REMOTE_AUTH_FILE) return resolve(env.REMOTE_AUTH_FILE);
  if (env.NODE_TEST_CONTEXT) return join(tmpdir(), `remote-test-${process.pid}`, "auth.json");
  const home = homedir();
  const base = process.platform === "win32" ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Remote")
    : process.platform === "darwin" ? join(home, "Library", "Application Support", "Remote")
    : join(env.XDG_DATA_HOME || join(home, ".local", "share"), "remote");
  return join(base, "dashboard", "auth.json");
}

export const settingsPath = (dataDir: string) => join(dataDir, SERVER_FILE);

/** server.json from the data folder, or the defaults when there is none. Throws SettingsError on a bad file. */
export function readSettings(dataDir: string): { settings: ServerSettings; exists: boolean } {
  const file = settingsPath(dataDir);
  if (!existsSync(file)) return { settings: defaultSettings(), exists: false };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new SettingsError(`${file} isn't valid JSON (${(e as Error).message}). Fix it, or delete it to go back to the defaults.`);
  }
  try {
    return { settings: validateSettings(raw), exists: true };
  } catch (e) {
    throw new SettingsError(`${(e as Error).message} (${file})`);
  }
}

/** Validates and writes server.json atomically, owner-only where the platform has modes. */
export function writeSettings(dataDir: string, settings: ServerSettings) {
  const clean = validateSettings(settings);
  mkdirSync(dataDir, { recursive: true });
  const file = settingsPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  const { minute, every, unit, ...backups } = clean.backups;
  writeFileSync(tmp, JSON.stringify({ ...clean, backups: {
    ...backups,
    ...(minute !== 0 && unit !== "hours" ? { minute } : {}),
    ...(every !== 1 ? { every } : {}),
    ...(unit !== "days" ? { unit } : {}),
  } }, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return clean;
}

const VIRTUAL = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|docker|^br-|^veth|^virbr|tailscale|ZeroTier|utun|Loopback/i;

/** An IPv4 address only a home network uses: 192.168, 10 or 172.16 to 172.31. */
export const isHomeAddress = (address: string) => /^(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(address);

/** An IPv4 address the internet can't reach: a home address, or 100.64 to 100.127, which private VPNs such as Tailscale use. */
export const isPrivateAddress = (address: string) => isHomeAddress(address) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(address);

type Interfaces = ReturnType<typeof networkInterfaces>;

/** This computer's private IPv4 addresses other computers can reach. A public one is never offered: that would put the server on the internet. */
export function lanAddresses(interfaces: Interfaces = networkInterfaces()): string[] {
  const all = Object.values(interfaces).flatMap((list) => list ?? []);
  return [...new Set(all.filter((a) => a.family === "IPv4" && !a.internal && isPrivateAddress(a.address)).map((a) => a.address))];
}

/** The address a home network most likely uses: a home address on a physical adapter, 192.168 first. Null when there is none. */
export function primaryLanAddress(interfaces: Interfaces = networkInterfaces()): string | null {
  const candidates: { address: string; score: number }[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal || !isHomeAddress(a.address)) continue;
      const kind = a.address.startsWith("192.") ? 3 : a.address.startsWith("10.") ? 2 : 1;
      candidates.push({ address: a.address, score: kind - (VIRTUAL.test(name) ? 10 : 0) });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address ?? null;
}

export type Network = {
  mode: Mode;
  /** The address people open. */
  origin: string;
  host: string;
  /** More addresses to listen on with the same server: loopback beside the lan address in lan mode. */
  extraHosts: string[];
  port: number;
  /** Serve HTTPS with the data folder's certificate (lan mode). */
  tls: boolean;
  trustProxy: boolean;
  /** Which settings an environment variable replaced, for diagnostics. */
  overridden: string[];
};

/**
 * Where the server listens and the origin it answers as, from server.json with environment variables on top:
 * REMOTE_ORIGIN, REMOTE_PORT (or PORT), REMOTE_HOST and REMOTE_TRUST_PROXY each replace their part.
 */
export function resolveNetwork(settings: ServerSettings, env: NodeJS.ProcessEnv = process.env, lan: () => string | null = primaryLanAddress): Network {
  const overridden: string[] = [];
  const port = Number(env.REMOTE_PORT || env.PORT) || 0;
  if (port) overridden.push(env.REMOTE_PORT ? "REMOTE_PORT" : "PORT");
  const listenPort = port || settings.port;
  let origin: string;
  let host: string;
  let extraHosts: string[] = [];
  if (settings.mode === "lan") {
    // Only the chosen address (and loopback), never every interface: a VPN or a second network stays out.
    const address = settings.lanAddress || lan();
    host = address ?? "127.0.0.1";
    if (address) extraHosts = ["127.0.0.1"];
    origin = `https://${address || "localhost"}:${listenPort}`;
  } else if (settings.mode === "proxy") {
    host = "127.0.0.1";
    origin = settings.publicUrl;
  } else {
    host = "127.0.0.1";
    origin = `https://localhost:${listenPort}`;
  }
  if (env.REMOTE_ORIGIN) {
    origin = env.REMOTE_ORIGIN;
    overridden.push("REMOTE_ORIGIN");
  }
  if (env.REMOTE_HOST) {
    host = env.REMOTE_HOST;
    extraHosts = [];
    overridden.push("REMOTE_HOST");
  }
  // Without server.json and REMOTE_PORT, the port follows REMOTE_ORIGIN as before.
  const finalPort = port || (env.REMOTE_ORIGIN && settings.mode === "local" && settings.port === DEFAULT_PORT ? Number(new URL(origin).port) || DEFAULT_PORT : settings.port);
  let trustProxy = settings.trustProxy;
  if (env.REMOTE_TRUST_PROXY !== undefined && env.REMOTE_TRUST_PROXY !== "") {
    trustProxy = env.REMOTE_TRUST_PROXY === "1";
    overridden.push("REMOTE_TRUST_PROXY");
  }
  // Forwarded client addresses are only believable when nothing but a local proxy can reach the server.
  if (trustProxy && !isLoopbackHost(host))
    throw new SettingsError(`REMOTE_TRUST_PROXY needs the server to listen on loopback only (127.0.0.1), not ${host}: anyone who can reach it directly could fake their address. Put the proxy on this computer, or turn REMOTE_TRUST_PROXY off.`);
  return { mode: settings.mode, origin: new URL(origin).origin, host, extraHosts, port: finalPort, tls: settings.mode === "lan", trustProxy, overridden };
}

/** This computer's own address, as a browser writes it: without the scheme's usual port, so 443 for https and 80 for http. */
export const localhostOrigin = (scheme: "http" | "https", port: number) => new URL(`${scheme}://localhost:${port}`).origin;

/** Whether a listen address is loopback only. */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h) || h === "::ffff:127.0.0.1";
}

export const dataDirOf = (authFile: string) => dirname(authFile);
