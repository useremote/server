// The text "Copy report" puts on the clipboard: plain Markdown to paste to a helper or an AI assistant. It says what is
// wrong without saying whose it is: no passwords or keys, and names and addresses are replaced.
import type { Check } from "../pages/diagnostics";
import { globalFields } from "./settings.ts";
import { getState } from "./store";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function scrub(text: string, names: string[]) {
  let out = text
    .replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu, "[email]")
    .replace(/(https?:\/\/)(?!localhost|127\.0\.0\.1)[^/\s"'<>)]+/gi, "$1[address]")
    .replace(/([a-z]:[\\/]+Users[\\/]+)[^\\/"'\r\n]+/gi, "$1[user]")
    .replace(/(?<![\d.])(?!127\.0\.0\.1|0\.0\.0\.0)\d{1,3}(\.\d{1,3}){3}(?![\d.]*\d)/g, "[address]")
    .replace(/\b[\p{L}\p{N}-]+\.(local|lan|home)\b/giu, "[address]")
    .replace(/(?<![\w:])(([0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}|([0-9a-f]{1,4}:){1,7}:([0-9a-f]{1,4}(:[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi, "[address]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[removed]");
  // Longest first, so a full name goes before the first name inside it.
  for (const name of [...new Set(names)].filter(n => n.trim().length > 1).sort((a, b) => b.length - a.length))
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(name.trim())}(?![\\p{L}\\p{N}])`, "giu"), "[name]");
  return out;
}

/** The server settings that can change how connecting behaves. */
const SETTINGS = ["session_idle_timeout_minutes", "max_allowed_stream_resolution", "max_allowed_frame_rate", "max_allowed_bitrate", "native_host_enabled"];
const PROBLEM = /fail|refused|denied|declined|locked|error|couldn't|invalid|blocked/i;

export function dashboardReport(checks: Check[], generatedAt: string) {
  const s = getState();
  const names = [s.server.instance_name, s.me?.name, s.me?.username,
    ...s.devices.flatMap(d => [d.name, d.owner?.name]), ...s.otherDevices.flatMap(d => [d.name, d.owner?.name]),
    ...s.users.flatMap(u => [u.name, u.username])].filter((n): n is string => !!n);
  const problems = s.events.filter(e => PROBLEM.test(e.text)).slice(0, 15);
  const settings = globalFields.filter(f => SETTINGS.includes(f.key));
  const values = s.server as Record<string, unknown>;
  return scrub([
    "# Remote dashboard report",
    "",
    `Made: ${generatedAt}`,
    `Version: ${s.releases?.current || "unknown"}${s.releases?.buildChannel ? ` (${s.releases.buildChannel})` : ""}`,
    `Browser: ${navigator.userAgent}`,
    `Secure connection: ${window.isSecureContext ? "yes" : "no"}`,
    `Devices: ${s.devices.length + s.otherDevices.length}, ${s.devices.filter(d => d.status === "offline").length} offline`,
    "",
    "## Checks",
    "",
    ...checks.map(c => `- ${({ pass: "Passed", warn: "Warning", fail: "Problem", skip: "Not checked" })[c.status]}: ${c.title}${c.detail ? `. ${c.detail}` : ""}`),
    "",
    "## Server settings",
    "",
    ...settings.map(f => `- ${f.label}: ${String(values[f.key])}`),
    "",
    "## Recent problems",
    "",
    ...(problems.length ? problems.map(e => `- ${e.time}: ${e.tag}, ${e.text}`) : ["None recorded."]),
    "",
  ].join("\n"), names);
}
