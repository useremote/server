import { readEncoders, type EncoderReport } from "@remote/engine-client";
import { viewDisplays, type Screen as DisplayRow } from "@remote/shared/displays";
import type { Capabilities } from "./permissions.ts";
import type { HostMessage } from "./host-message.ts";

/** `uptime` is the host computer's. Engine and app uptimes come from hosts that report them. */
/** `codecs` is what the host's engine encodes, from hosts that report it. */
type LocalAllow = Pick<Capabilities, "input" | "elevated" | "displays" | "audio">;
/** The host computer's machine-wide ceiling (Remote Connect's src/level.rs), from hosts that report it. */
export type HostLevel = "view" | "control" | "administrative";
export type Health = { /** The computer asks its person before each connection (Remote Connect's src/consent.rs). */ askFirst?: boolean; level?: HostLevel; restrictedFiles?: boolean; liveAccess?: boolean; localAllow?: LocalAllow; enabled: boolean; uptime: number; engineUptime?: number; appUptime?: number; cpu?: number; memory?: number; monitors: { id: number; name: string; hdr?: boolean; primary?: boolean }[]; codecs?: EncoderReport; /** The host takes `tune` lines: bitrate, frame rate and picture size on a running stream. */ liveTune?: boolean;
  /** The computer lets inactivity end or pause a session ("Disconnect inactive people"). Off only when it says so. */
  autoDisconnect?: boolean;
  /** The computer lets a stream be lowered while its tab is hidden ("Lower quality in hidden tabs"). Off only when it says so. */
  lowerHidden?: boolean;
  /** The virtual display the owner may switch, from hosts that offer it (Remote Connect's src/virtual_display.rs). */
  virtualDisplay?: VirtualDisplay;
  /** Administrative sessions work: Remote Connect allows them, and the helper that takes their input can be reached (uac.ts). */
  adminInput?: boolean;
  /** The helper for Windows permission prompts is installed there. */
  permissionPrompts?: boolean;
  /** The lock screen may be used through that helper. Missing from versions that can't. */
  lockScreen?: boolean;
  /** The Windows screen that takes no remote input now. The host pauses it, and so does this server (setSecure). */
  secureDesktop?: SecureDesktop | null };
const SECURE_DESKTOPS = ["uac", "locked", "other"] as const;
export type SecureDesktop = typeof SECURE_DESKTOPS[number];
export const readSecure = (value: unknown): SecureDesktop | null => SECURE_DESKTOPS.find(s => s === value) ?? null;
function integer(n: unknown, min: number, max: number): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
}
function displayRows(rows: unknown): rows is DisplayRow[] {
  return Array.isArray(rows) && rows.length <= 64 && new Set(rows.map(r => r?.id)).size === rows.length &&
    rows.every(r => integer(r?.id, 1, 65535) && typeof r.virtualized === "boolean" &&
      integer(r.x, -32767, 32767) && integer(r.y, -32767, 32767) && integer(r.width, 1, 16384) &&
      integer(r.height, 1, 16384) && integer(r.hz, 1, 1000) && integer(r.rotation, 0, 3) &&
      (r.stream == null || integer(r.stream, 0, 63)));
}
export function canEdit(raw: string, offer: VirtualDisplay) {
  const screens = offer.screens;
  if (!screens || /[\r\n]/.test(raw)) return false;
  const enabled = offer.state !== "unavailable" && !offer.reason;
  let change;
  try { change = JSON.parse(raw); } catch { return false; }
  if (change === "add") return enabled && screens.length < 64;
  if (!change || Object.keys(change).length !== 1) return false;
  if (integer(change.remove, 1, 65535)) return enabled && screens.length > 1 &&
    screens.some(r => r.id === change.remove && r.virtualized);
  const rows: unknown = change.arrange;
  return displayRows(rows) && rows.length > 0 && rows.every(r => screens.some(s =>
    s.id === r.id && s.virtualized === r.virtualized && (s.virtualized ? enabled && virtualSize(r, s) : s.rotation === r.rotation)));
}
/** The driver's bounds for a virtual display's mode (display-modes.ts MODE_MIN, MODE_MAX; layout.rs on the host). */
const VIRTUAL_MIN = 480, VIRTUAL_MAX = 4096;
/** A virtual display keeps its size (or the same size turned), or takes a new one inside the driver's bounds. */
function virtualSize(r: DisplayRow, s: DisplayRow) {
  const kept = (r.width === s.width && r.height === s.height) || (r.width === s.height && r.height === s.width);
  return kept || [r.width, r.height].every(n => n >= VIRTUAL_MIN && n <= VIRTUAL_MAX);
}
/** `driver` is how Windows has the host's driver (virtual_display.rs Driver::name). */
type VirtualDisplay = { screens?: DisplayRow[]; reason?: string; error?: string; state: "on" | "off" | "unavailable"; mode?: string; savedMode?: string; modes: string[];
  driver?: VirtualDriver };
const VIRTUAL_DRIVERS = ["ready", "missing", "failed", "disabled", "restart"] as const;
type VirtualDriver = typeof VIRTUAL_DRIVERS[number];
const VIRTUAL_MODE = /^[1-9][0-9]{3}x[1-9][0-9]{2,3}@[1-9][0-9]{1,2}$/;
/** Whether the display the stream starts on is turned upright: the sizes on offer are landscape and follow it. */
export function isPortraitDisplay(health: Health, id: number | undefined) {
  const shape = id === undefined ? undefined : viewDisplays(health.monitors, health.virtualDisplay?.screens).find(d => d.id === String(id));
  return !!shape && shape.height > shape.width;
}
function readVirtualDisplay(raw: unknown): VirtualDisplay | undefined {
  const v = raw as { screens?: unknown; reason?: unknown; error?: unknown; state?: unknown; mode?: unknown; savedMode?: unknown; modes?: unknown; driver?: unknown } | undefined;
  if (!v || (v.state !== "on" && v.state !== "off" && v.state !== "unavailable") || !Array.isArray(v.modes) || v.modes.length > 16 ||
      !v.modes.every(m => typeof m === "string" && VIRTUAL_MODE.test(m))) return;
  const modes = v.modes as string[];
  const known = (m: unknown) => typeof m === "string" && modes.includes(m) ? m : undefined;
  const message = (s: unknown) => typeof s === "string" ? s.slice(0, 240) : undefined;
  return { state: v.state, mode: known(v.mode), savedMode: known(v.savedMode), modes,
    screens: displayRows(v.screens) ? v.screens.map(({ id, virtualized, x, y, width, height, hz, rotation, stream }) =>
      ({ id, virtualized, x, y, width, height, hz, rotation, stream })) : undefined,
    reason: message(v.reason), error: message(v.error),
    driver: VIRTUAL_DRIVERS.find(d => d === v.driver) };
}
/** What the host app says about itself. Kept after it disconnects, until the dashboard restarts. */
export type System = { os?: string; version?: string };

export function healthReport(message: HostMessage): (Health & System) | undefined {
  const h = message as unknown as Health & System & { files?: { restricted?: boolean } };
  if (typeof h.enabled !== "boolean" || !Number.isSafeInteger(h.uptime) || h.uptime < 0 ||
      !Array.isArray(h.monitors) || h.monitors.length > 64 ||
      !h.monitors.every((m, i) => m?.id === i && typeof m.name === "string" && m.name.length <= 100)) return;
  const percent = (x?: number) => typeof x === "number" && x >= 0 && x <= 100 ? x : undefined;
  const seconds = (x?: number) => Number.isSafeInteger(x) && x! >= 0 ? x : undefined;
  const label = (x: unknown, max: number) => typeof x === "string" && x.trim() && x.length <= max && !/[\u0000-\u001f]/.test(x) ? x.trim() : undefined;
  const local = h.localAllow;
  const level = (["view", "control", "administrative"] as const).find(l => l === h.level);
  // The level is the computer's ceiling: it narrows the allow list it came with, whatever that says.
  const localAllow = local === undefined ? undefined : { input: local?.input === true && level !== "view",
    elevated: local?.elevated === true && level !== "view" && level !== "control",
    displays: local?.displays === true, audio: local?.audio === true };
  return { level, localAllow, enabled: h.enabled, uptime: h.uptime, engineUptime: h.enabled ? seconds(h.engineUptime) : undefined, appUptime: seconds(h.appUptime),
    cpu: percent(h.cpu), memory: percent(h.memory), monitors: h.monitors.map(({id, name, hdr, primary}) => ({id, name,
      hdr: typeof hdr === "boolean" ? hdr : undefined, primary: primary === true ? true : undefined })),
    os: label(h.os, 100), version: label(h.version, 32), codecs: readEncoders(h.codecs),
    restrictedFiles: h.files?.restricted === true,
    liveAccess: h.liveAccess === true,
    askFirst: h.askFirst === true,
    liveTune: h.liveTune === true,
    autoDisconnect: h.autoDisconnect !== false, lowerHidden: h.lowerHidden !== false,
    adminInput: h.adminInput === true, permissionPrompts: h.permissionPrompts === true, lockScreen: typeof h.lockScreen === "boolean" ? h.lockScreen : undefined, secureDesktop: readSecure(h.secureDesktop),
    virtualDisplay: readVirtualDisplay(h.virtualDisplay) };
}
