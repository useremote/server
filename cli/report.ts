// The report "Copy report" shows and copies: plain Markdown someone can paste to a helper or an AI assistant. main.ts
// passes it through scrub (dashboard/server/scrub.ts), so it says what is wrong without saying whose computer it is.
import { release } from "node:os";
import type { Check } from "../dashboard/server/diagnostics.ts";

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
