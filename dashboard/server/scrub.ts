// Takes secrets, names and addresses out of text that people read or share: the report of `remote-server diagnose`, and
// the log of each check (diagnostics.ts). It then says what is wrong without saying whose computer it is.
import { readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dataDirOf, settingsPath } from "./server-config.ts";

/** Removes secrets from text: PEM blocks, bearer tokens, cookies and long random-looking strings. */
export function redactText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, "[redacted pem]")
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/(#setup=)[^\s"']+/g, "$1[redacted]")
    .replace(/(__Host-[A-Za-z_]+=)[^;\s"']+/g, "$1[redacted]")
    .replace(/(token|secret|password|credential)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, (m) => (/^[0-9a-f]{40,}$/i.test(m) && m.length === 40 ? m : "[redacted]"));
}

const NAME_KEY = /^(name|username|displayName|deviceName|hostName|host|label)$/i;

/** Every name in the account data: people, devices, and whatever else is called something there. */
export function namesIn(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) namesIn(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && NAME_KEY.test(k) && v.trim().length > 1) out.add(v.trim());
      else namesIn(v, out);
    }
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Addresses that say nothing about whose computer this is. */
const KEPT_HOSTS = new Set(["localhost", "127.0.0.1", "github.com"]);

export type Private = { computer: string; user: string; home: string; names: Iterable<string>; /** Host names of this server, also where they stand without https://. */ hosts: Iterable<string> };

export function scrub(text: string, p: Private): string {
  // PowerShell's JSON writes these four as codes, so a name such as O'Brien would be missed.
  let out = redactText(text.replace(/(?<!\\)\\u00(26|27|3c|3e)/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  const hide = (word: string, placeholder: string) => {
    if (word.length > 1) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, "giu"), placeholder);
  };
  const longestFirst = (words: Iterable<string>) => [...words].sort((a, b) => b.length - a.length);
  out = out.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu, "[email]");
  out = out.replace(/(https?:\/\/)(\[[0-9a-f:]+\]|[^/\s:"'<>)]+)/gi, (all, scheme: string, host: string) =>
    KEPT_HOSTS.has(host.toLowerCase()) ? all : `${scheme}[address]`);
  for (const host of longestFirst(p.hosts)) if (!KEPT_HOSTS.has(host.toLowerCase())) hide(host, "[address]");
  if (p.home) out = out.replace(new RegExp(escape(p.home).replace(/\\\\|\//g, "[\\\\/]+"), "gi"), "[home folder]");
  out = out.replace(/([a-z]:[\\/]+Users[\\/]+)[^\\/"'\r\n]+/gi, "$1[user]");
  hide(p.computer, "[computer]");
  // Longest first, so a full name goes before the first name inside it.
  for (const name of longestFirst(p.names)) hide(name, "[name]");
  hide(p.user, "[user]");
  out = out.replace(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.]*\d)/g, (ip: string) => (ip === "127.0.0.1" || ip === "0.0.0.0" ? ip : "[address]"));
  // IPv6 and hardware addresses. A time of day has only two colons.
  return out.replace(/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi, "[address]");
}

/** The host in an address, or the text itself when it isn't one, as in settings that need repair. */
export function hostOf(address: string): string {
  try {
    return new URL(address).hostname;
  } catch {
    return address.trim();
  }
}

/** What is private on this computer and in this server's data. */
export function privateHere(authFile: string, env: NodeJS.ProcessEnv = process.env): Private {
  let names = new Set<string>();
  try {
    names = namesIn(JSON.parse(readFileSync(authFile, "utf8")));
  } catch {}
  const addresses = [env.REMOTE_ORIGIN];
  try {
    // Read as it is, also when the settings aren't valid.
    addresses.push((JSON.parse(readFileSync(settingsPath(dataDirOf(authFile)), "utf8")) as { publicUrl?: string }).publicUrl);
  } catch {}
  let user = "";
  try {
    user = userInfo().username;
  } catch {}
  return { computer: hostname(), user, home: homedir(), names, hosts: addresses.filter((a) => typeof a === "string" && a !== "").map((a) => hostOf(a!)) };
}
