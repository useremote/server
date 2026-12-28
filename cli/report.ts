// The report "Copy report" shows and copies: plain Markdown someone can paste to a helper or an AI assistant. Secrets
// are removed (diagnostics.ts redactText), and the computer's, user's, devices' and people's names, addresses and
// email addresses are replaced, so it says what is wrong without saying whose computer it is.
import { readFileSync } from "node:fs";
import { homedir, hostname, release, userInfo } from "node:os";
import { redactText, type Check } from "../dashboard/server/diagnostics.ts";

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

export type Private = { computer: string; user: string; home: string; names: Iterable<string> };

export function scrub(text: string, p: Private): string {
  let out = redactText(text);
  const hide = (word: string, placeholder: string) => {
    if (word.length > 1) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, "giu"), placeholder);
  };
  out = out.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu, "[email]");
  out = out.replace(/(https?:\/\/)(\[[0-9a-f:]+\]|[^/\s:"'<>)]+)/gi, (all, scheme: string, host: string) =>
    KEPT_HOSTS.has(host.toLowerCase()) ? all : `${scheme}[address]`);
  if (p.home) out = out.replace(new RegExp(escape(p.home).replace(/\\\\|\//g, "[\\\\/]+"), "gi"), "[home folder]");
  out = out.replace(/([a-z]:[\\/]+Users[\\/]+)[^\\/"'\r\n]+/gi, "$1[user]");
  hide(p.computer, "[computer]");
  // Longest first, so a full name goes before the first name inside it.
  for (const name of [...p.names].sort((a, b) => b.length - a.length)) hide(name, "[name]");
  hide(p.user, "[user]");
  out = out.replace(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.]*\d)/g, (ip: string) => (ip === "127.0.0.1" || ip === "0.0.0.0" ? ip : "[address]"));
  // IPv6 and hardware addresses. A time of day has only two colons.
  return out.replace(/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi, "[address]");
}

export function privateHere(authFile: string): Private {
  let names = new Set<string>();
  try {
    names = namesIn(JSON.parse(readFileSync(authFile, "utf8")));
  } catch {}
  let user = "";
  try {
    user = userInfo().username;
  } catch {}
  return { computer: hostname(), user, home: homedir(), names };
}

export type ReportFacts = {
  version: string;
  channel: string;
  state: string;
  mode: string;
  port: number;
  origin: string;
  atSignIn: boolean;
  daily: boolean;
  /** Why it isn't working, as far as the files say. */
  problems: string[];
  checks: Check[] | null;
  log: string[];
};

const MODE: Record<string, string> = { lan: "other devices at home", proxy: "own web address", local: "this computer only" };

export function markdown(f: ReportFacts): string {
  const failing = f.checks?.filter((c) => c.status === "warn" || c.status === "fail") ?? [];
  return [
    "# Remote Server report",
    "",
    "What I was trying to do: ",
    "",
    `- Version: ${f.version} (${f.channel}), Node ${process.version}, ${process.platform} ${release()}`,
    `- Server: ${f.state}`,
    `- Reached by: ${MODE[f.mode] ?? f.mode}, port ${f.port}, ${f.origin || "no address"}`,
    `- Starts with Windows: ${f.atSignIn ? "yes" : "no"}. Automatic backups: ${f.daily ? "on" : "off"}`,
    ...(f.problems.length ? ["", "## Problem", "", ...f.problems] : []),
    "",
    "## Tests that didn't pass",
    "",
    ...(f.checks === null ? ["The tests didn't run."] : failing.length ? failing.map((c) => `- ${c.title} (${c.status}): ${c.detail}`) : ["All passed."]),
    "",
    "## Last log lines",
    "",
    "```text",
    ...(f.log.length ? f.log.map((l) => l.replaceAll("```", "'''")) : ["None"]),
    "```",
    "",
  ].join("\n");
}
