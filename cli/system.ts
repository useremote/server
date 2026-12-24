// Operating system integration for the CLI: showing files, and starting Remote Server when the user signs in.
// The commands are built by pure functions so tests check them without opening anything.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, totalmem } from "node:os";
import { dirname, join, win32 } from "node:path";
import { run } from "../../dashboard/server/diagnostics.ts";

export type Command = { cmd: string; args: string[] };

/** Windows programs by full path, so one of the same name on PATH or in the working folder is never started. */
const windowsDir = () => process.env.SystemRoot || process.env.windir || "C:\\Windows";
export const EXPLORER = () => win32.join(windowsDir(), "explorer.exe");
export const RUNDLL32 = () => win32.join(windowsDir(), "System32", "rundll32.exe");

/** Opens a folder in the file manager. */
export function openFolderCommand(path: string, platform = process.platform): Command {
  if (platform === "win32") return { cmd: EXPLORER(), args: [path] };
  if (platform === "darwin") return { cmd: "open", args: [path] };
  return { cmd: "xdg-open", args: [path] };
}

/** Shows a file selected in its folder. Linux file managers have no common way to select, so the folder opens. */
export function revealCommand(path: string, platform = process.platform): Command {
  if (platform === "win32") return { cmd: EXPLORER(), args: [`/select,${path}`] };
  if (platform === "darwin") return { cmd: "open", args: ["-R", path] };
  return { cmd: "xdg-open", args: [dirname(path)] };
}

/** Opens a file with the app associated with its type. */
export function openFileCommand(path: string, platform = process.platform): Command {
  // Explorer opens a file with its associated app, like a double-click, without cmd's quoting rules.
  if (platform === "win32") return { cmd: EXPLORER(), args: [path] };
  if (platform === "darwin") return { cmd: "open", args: [path] };
  return { cmd: "xdg-open", args: [path] };
}

/** Windows' "Open with" chooser, for a file type with no app. */
export const openWithCommand = (path: string): Command => ({ cmd: RUNDLL32(), args: ["shell32.dll,OpenAs_RunDLL", path] });

export function launch(c: Command) {
  const child = spawn(c.cmd, c.args, { detached: true, stdio: "ignore", windowsHide: c.cmd !== EXPLORER() });
  child.on("error", () => {});
  child.unref();
}

// ---------- start at sign-in ----------

export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const RUN_VALUE = "Remote Server";

/**
 * What runs at sign-in: the Remote Server app when it called the CLI (it passes REMOTE_SERVER_APP), which starts the
 * server and sits in the notification area; otherwise this CLI's `start`.
 */
export function signInCommand(env: NodeJS.ProcessEnv, cliMain: string, minimized: boolean): string[] {
  if (env.REMOTE_SERVER_APP) return [env.REMOTE_SERVER_APP, "--autostart", ...(minimized ? ["--minimized"] : [])];
  return [process.execPath, cliMain, "start"];
}

// Windows reads backslashes as escapes only before a quote, so those are doubled.
const quote = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/(\\*)("|$)/g, (_, slashes: string, end: string) => slashes + slashes + (end && '\\"'))}"` : a);

/** The registry, desktop entry or launch agent change that turns start at sign-in on or off. */
export function autostartPlan(on: boolean, command: string[], platform = process.platform, home = homedir()):
  { kind: "registry"; args: string[] } | { kind: "file"; path: string; body: string | null } {
  if (platform === "win32") {
    return { kind: "registry", args: on ? ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", command.map(quote).join(" "), "/f"] : ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"] };
  }
  if (platform === "darwin") {
    const path = join(home, "Library", "LaunchAgents", "dev.remote.server.plist");
    const args = command.map((a) => `    <string>${a.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`).join("\n");
    return { kind: "file", path, body: on ? `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.remote.server</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
` : null };
  }
  const path = join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "autostart", "remote-server.desktop");
  return { kind: "file", path, body: on ? `[Desktop Entry]\nType=Application\nName=Remote Server\nExec=${command.map(quote).join(" ")}\nX-GNOME-Autostart-enabled=true\n` : null };
}

export async function applyAutostart(on: boolean, command: string[]) {
  const plan = autostartPlan(on, command);
  if (plan.kind === "registry") {
    const out = await run("reg.exe", plan.args);
    // Deleting a value that isn't there is fine.
    if (out.code !== 0 && on) throw new Error(`Couldn't change start at sign-in: ${out.stderr.trim() || out.stdout.trim()}`);
    return;
  }
  if (plan.body === null) rmSync(plan.path, { force: true });
  else {
    mkdirSync(dirname(plan.path), { recursive: true });
    writeFileSync(plan.path, plan.body);
  }
}

// ---------- resources ----------

const percent = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 1000) / 10) : null);

/**
 * The three numbers the app and `status` show, as percentages of this computer: the server's CPU across every core,
 * its memory, and how full the data folder's drive is. CPU and memory are null while it isn't running.
 */
export function resourcePercents(server: { cpu: number; rss: number } | null, cores: number, memory: number,
  disk: { blocks: number; bfree: number } | null) {
  return {
    cpuPercent: server ? percent(server.cpu, 100 * Math.max(1, cores)) : null,
    memoryPercent: server ? percent(server.rss, memory) : null,
    diskPercent: disk ? percent(disk.blocks - disk.bfree, disk.blocks) : null,
  };
}

/** resourcePercents for the running server's report and the drive that holds `dataDir`. */
export function resources(server: { cpu: number; rss: number } | null, dataDir: string) {
  let disk: { blocks: number; bfree: number } | null = null;
  try {
    const s = statfsSync(existsSync(dataDir) ? dataDir : dirname(dataDir));
    disk = { blocks: Number(s.blocks), bfree: Number(s.bfree) };
  } catch {}
  return resourcePercents(server, availableParallelism(), totalmem(), disk);
}
