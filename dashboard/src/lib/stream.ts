import { deviceById, getState, sessionSettingsFor, setState, toasts } from "./store";
import { lockNeedsValues, type Access, type LockNeeds, type LockScreen, type SessionSettings, type SecureDesktop, type StreamPermissions, type StreamStats, type UacPrompt } from "./types";
import { accessAtMost, isAccess } from "./access";
import { comboLines } from "./shortcuts";
import { transferMessage } from "./transfer";
import { StreamMeter, type TelemetrySample } from "./stream-telemetry";
import { Adapter, autoBitrateKbps, type AdaptOverrides, type Pressure } from "./stream-adapt";
import { policyFor } from "./stream-policy";
import { HELD_REASON, tuneLine } from "./stream-focus";
import { isOwnerAccount } from "./owner";
import { COLOR_PROFILES, readEngineStats, streamBitratePreset, STREAM_RESTART_CLOSE, type ColorProfile, type DecoderReport, type EngineStats } from "@remote/engine-client";
import { RelativeMotion } from "./relative-motion";
import { openPipeline } from "./video-pipeline";
import { touchGestures } from "./touch-gestures";

export type ViewerPhase = "Connecting" | "Approval" | "Connected" | "Adapting" | "Reconnecting" | "Paused" | "Disconnected";

/** Whether this tab is in front: visible, and the window has focus. A tab that isn't is throttled by the server. */
export const tabInFront = () => document.visibilityState === "visible" && document.hasFocus();

/** What the browser can say about its network, when it can. Chromium only. */
export interface NetworkHint {
  type?: string;
  downlinkMbps?: number;
  rttMs?: number;
}

export interface ViewerStats extends StreamStats {
  phase: ViewerPhase;
  colorFormat?: "hdr" | "444" | "sdr";
  sessionId?: string;
  displayId?: number;
  /** This session's mode, as the server granted it. */
  access?: Access;
  permissions?: StreamPermissions;
  audioAvailable?: boolean;
  endedReason?: string;
  /** Shown over the screen while there is no picture. */
  message?: string;
  telemetry?: TelemetrySample;
  /** The host engine's capture and encode counters, for the owner while the stats overlay is open. Absent from
   * engines and hosts that don't report them. */
  engine?: EngineStats;
  /** Connect to first picture, in ms. */
  startupMs?: number;
  /** Whether this browser offers hardware decoding for the codec. Undefined until known. */
  hardwareDecode?: boolean;
  network?: NetworkHint;
  /** A Windows screen that takes no remote input is showing: the server drops it until the screen is gone. */
  secureDesktop?: SecureDesktop | null;
  /** The Windows permission prompt that is open, and whether the computer lets prompts be answered remotely at all. */
  uacPrompt?: UacPrompt | null;
  permissionPrompts?: boolean;
  /** The computer's lock screen, while this session can use it, or what is missing for that while it is locked. */
  lockScreen?: LockScreen | null;
  lockNeeds?: LockNeeds | null;
  /** `videoKey` of the settings this stream started with. */
  applied?: string;
  /** The host changes bitrate, frame rate and size on this running stream, so adapting does not reconnect. */
  liveTune?: boolean;
  /** The server lowered this stream because the tab has been in the background. */
  throttled?: boolean;
  /** This browser watches someone else's stream, View only (the server's shared sessions). */
  shared?: boolean;
  /** Who is in the session: the person in control and those watching. `you` marks this browser. */
  participants?: Participant[];
  /** The person in control keeps more viewers out. */
  restricted?: boolean;
  /** The stream ended after its retries ran out for a reason that can pass, such as the host going offline. */
  retryable?: boolean;
  adapt?: {
    /** The ceiling adaptation works under, in kbps. */
    ceilingKbps: number;
    /** The bitrate adaptation holds the stream at now, in kbps. */
    kbps: number;
    /** The highest frame rate the stream has reached. A still desktop sends fewer frames, so this is not the current rate. */
    peakFps: number;
    manualCeiling: boolean;
    /** What adaptation holds now, or undefined at full quality. */
    held?: string;
    pressure?: Pressure;
  };
}

/** Active settings that take effect at startup. Inactive inputs need no restart. */
export function videoKey(s: SessionSettings) {
  const dimensions = s.stream_resolution === "custom" ? [s.stream_custom_width, s.stream_custom_height]
    : s.stream_resolution === "fixed" ? [s.stream_height, s.stream_aspect] : [];
  const bitrate = s.stream_bitrate_auto ? streamBitratePreset(s) : s.stream_bitrate;
  // The preset decides Automatic's resolution ceiling, bitrate share and codec order at the start of a stream.
  return JSON.stringify([s.stream_preset, s.stream_resolution, dimensions, s.stream_fps, bitrate]);
}

export function hasPendingStreamSettings(stats: ViewerStats | undefined, settings: SessionSettings) {
  return stats?.phase === "Connected" && stats.applied !== videoKey(settings);
}

export type Participant = { id: string; name: string; seat: "control" | "view"; you?: boolean; /** You may disconnect them. */ ends?: boolean };
function readParticipants(raw: unknown): Participant[] | undefined {
  if (!Array.isArray(raw) || raw.length > 64) return undefined;
  const rows = raw.filter((p): p is Participant => !!p && typeof p.id === "string" && typeof p.name === "string" && (p.seat === "control" || p.seat === "view"));
  return rows.length === raw.length ? rows.map(({ id, name, seat, you, ends }) => ({ id, name, seat, you: you === true || undefined, ends: ends === true || undefined })) : undefined;
}

function publish(id: string, stats: ViewerStats) {
  setState(s => ({ streamStats: { ...s.streamStats, [id]: stats } }));
}

interface Player {
  canvas: HTMLCanvasElement;
  /** The picture's own size. Its canvas may be drawn by a worker, and then says nothing about it. */
  size(): [width: number, height: number];
  settingsKey: string;
  /**
   * `keepPicture` leaves the last frame on screen for the stream that replaces this one, and returns
   * what to call once it has.
   */
  close(keepPicture?: boolean): (() => void) | void;
  send(line: string): void;
  /** Re-read playback, scaling and enhancement from the session settings. */
  apply(): void;
  access: Access;
  permissions: StreamPermissions;
  /** The host takes `tune` lines (the intro says so): quality changes need no reconnect. */
  liveTune: boolean;
  /** The permission prompt or lock screen that takes the keyboard and mouse now, in an Administrative session. */
  prompt?: string;
  /** Set by mountStream: called when a running stream drops for a reason worth reconnecting after. */
  onDrop?: () => void;
  /** Set by mountStream: called when the server ended the stream because this tab stayed in the background. */
  onAway?: () => void;
  /** Set by mountStream: called when the stream should restart with new settings. */
  onRestart?: (reason: "adapt" | "settings") => void;
}

// Server close codes (dashboard/server/devices.ts). Host offline, network drops and a lowered
// maximum (4005, after which the server picks the mode again) are retried, and so is a shared stream that changed
// hands (4014: its controller left or was taken over), which this browser joins again.
const retryable = (code: number) => code === 4012 || code === 1006 || code === 1001 || code === 4005 || code === 4014;
function closeReason(code: number, pending = false, reason = "", byComputer = false) {
  // Waiting for the person at the computer (Ask me before each connection), not an administrator.
  if (pending && byComputer && (code === 4001 || code === 4003))
    return code === 4003 ? "The person at the computer didn't allow this connection." : "The person at the computer didn't answer in time.";
  switch (code) {
    case 4001: return pending ? "Nobody answered the request in time." : reason === "Ended by administrator" ? "Someone who manages this device disconnected you." : "The session ended, or you no longer have access.";
    case 4003: return pending ? "The request to connect was declined." : "You don't have access to this device.";
    case 4005: return "Your access changed. Reconnecting with what you may use now.";
    case 4014: return reason ? `${reason}. Reconnecting.` : "The session changed hands. Reconnecting.";
    case 4009: return reason === HELD_REASON ? "This device is held for someone who stepped away from it."
      : reason ? reason + "." : "Someone else is connected to this device.";
    case 4013: return "Paused while this tab was in the background.";
    case 4012: return "The device is offline.";
    case 1006: case 1001: return "The connection to Remote Server was lost.";
    default: return "The session ended, or you no longer have access.";
  }
}
const codecNames: Record<string, string> = { h264: "H.264", hevc: "HEVC", av1: "AV1" };
const codecStrings: Record<string, string> = { h264: "avc1.640033", hevc: "hev1.1.6.L153.B0", av1: "av01.0.12M.08", ...COLOR_PROFILES };
/**
 * Codecs whose decoder failed in this browser: reported as not decodable for 30 days, so an automatic codec moves on
 * instead of failing first at every connection, as upstream does (util/CodecAuto.js). Kept per browser version.
 */
const FAILED_KEY = "remote.codec_failed", FAILED_MS = 30 * 86_400_000;
function failedCodecs(): Record<string, number> {
  try {
    const kept = JSON.parse(localStorage.getItem(FAILED_KEY) ?? "{}")[navigator.userAgent];
    const now = Date.now();
    return Object.fromEntries(Object.entries(kept ?? {}).filter(([, at]) => typeof at === "number" && now >= at && now - at < FAILED_MS)) as Record<string, number>;
  } catch {
    return {};
  }
}
function noteFailedCodec(codec: string) {
  try {
    localStorage.setItem(FAILED_KEY, JSON.stringify({ [navigator.userAgent]: { ...failedCodecs(), [codec]: Date.now() } }));
  } catch { /* Not kept: the next connection finds out again. */ }
}
const decoderReports = new Map<string, Promise<DecoderReport>>();

/**
 * What this browser decodes, for the server's automatic codec (packages/engine-client chooseCodec). "hardware" when
 * WebCodecs has a hardware decoder for the codec and Media Capabilities, where the browser has it, calls decoding at
 * this size, frame rate and bitrate smooth and power efficient. "software" when it decodes the codec otherwise.
 * Codecs it cannot decode, or that failed here, are left out. Asked once per size, and never for longer than a second.
 */
export function decoderReport(width: number, height: number, fps: number, kbps: number) {
  if (!globalThis.VideoDecoder) return Promise.resolve<DecoderReport>({});
  const key = [width, height, fps, kbps].join(" ");
  let report = decoderReports.get(key);
  if (!report) {
    const probe = async (name: string) => {
      const config: VideoDecoderConfig = { codec: codecStrings[name], codedWidth: width, codedHeight: height, optimizeForLatency: true };
      const supported = async (hardwareAcceleration: HardwareAcceleration) =>
        !!(await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration }).catch(() => undefined))?.supported;
      if (!(await supported("no-preference"))) return;
      if (!(await supported("prefer-hardware"))) return "software" as const;
      if (Object.hasOwn(COLOR_PROFILES, name)) return "hardware" as const;
      const info = await navigator.mediaCapabilities?.decodingInfo({ type: "file", video: {
        contentType: `video/mp4; codecs="${codecStrings[name]}"`, width, height, framerate: fps, bitrate: kbps * 1000,
      } }).catch(() => undefined);
      return !info || (info.smooth && info.powerEfficient) ? "hardware" as const : "software" as const;
    };
    report = Promise.all(Object.keys(codecStrings).map(async name => [name, await probe(name)] as const))
      .then(entries => Object.fromEntries(entries.filter(([, v]) => v)) as DecoderReport, () => ({}));
    decoderReports.set(key, report);
  }
  // A browser that takes longer reports nothing this time, and the server streams H.264.
  return Promise.race([report, new Promise<DecoderReport>(r => setTimeout(() => r({}), 1000))])
    .then(r => { const failed = failedCodecs(); return Object.fromEntries(Object.entries(r).filter(([name]) => !(name in failed))); });
}

const players = new Map<string, Player>();
/** Adaptation lives as long as the session page, across the reconnects it causes. */
const adapters = new Map<string, { settingsKey: string; controller: Adapter; rttBase?: number }>();

/** Permissions a server that predates them implies for a mode. */
function impliedPermissions(access: Access): StreamPermissions {
  return { input: access !== "view", elevated: access === "full", displays: true, clipboard: false, files: false, audio: true };
}

function readPermissions(raw: unknown, access: Access): StreamPermissions | undefined {
  if (raw === undefined) return impliedPermissions(access);
  if (!raw || typeof raw !== "object") return;
  const r = raw as Record<string, unknown>;
  const keys = ["input", "elevated", "displays", "clipboard", "files", "audio"] as const;
  if (!keys.every(k => typeof r[k] === "boolean")) return;
  return Object.fromEntries(keys.map(k => [k, r[k]])) as unknown as StreamPermissions;
}

function networkHint(): NetworkHint | undefined {
  const c = (navigator as Navigator & { connection?: { effectiveType?: string; type?: string; downlink?: number; rtt?: number } }).connection;
  if (!c) return;
  return { type: c.type && c.type !== "unknown" ? c.type : c.effectiveType, downlinkMbps: c.downlink, rttMs: c.rtt };
}

export function closeStream(id: string) {
  players.get(id)?.close();
}

export function monitorOptions(id: string) {
  const displays = deviceById(id)?.displays?.filter(d => /^(0|[1-9]\d?)$/.test(d.id)) ?? [];
  return displays.length > 1 ? [{ id: "-1", label: "Primary monitor" }, ...displays] : displays;
}

export function selectDisplay(id: string, display: string) {
  const p = players.get(id);
  if (!p?.permissions.displays || !monitorOptions(id).some(d => d.id === display)) return;
  p.send("display " + display);
}

export function editDisplays(id: string, change: unknown) {
  const p = players.get(id);
  if (p?.permissions.displays) p.send("virtual edit " + JSON.stringify(change));
}

/** Turns the host's virtual display on at a mode it offers, or off. The dashboard and the host check it again. */
export function setVirtualDisplay(id: string, mode: string | null) {
  const p = players.get(id);
  const offer = deviceById(id)?.health?.virtualDisplay;
  if (!p?.permissions.displays || !offer || offer.state === "unavailable" || (mode !== null && !offer.modes.includes(mode))) return;
  p.send(mode === null ? "virtual off" : "virtual on " + mode);
}

/** Apply this device's playback, scaling and enhancement settings to its open stream. */
export function applyViewerSettings(id: string) {
  players.get(id)?.apply();
}

/** Reconnect with the saved settings, keeping the picture on screen until the new stream starts. */
export function restartStream(id: string) {
  players.get(id)?.onRestart?.("settings");
}

export function sendKeys(id: string, combo: string) {
  const p = players.get(id);
  if (!p || p.access === "view" || !p.permissions.input || !p.permissions.elevated) throw new Error("These keys need Administrative mode.");
  if (combo === "Ctrl+Alt+Del") return p.send("attention");
  const lines = comboLines(combo);
  if (!lines) throw new Error("Unknown shortcut.");
  for (const line of lines) p.send(p.prompt ? `uac ${p.prompt} ${line}` : line);
}

/** Sends input made somewhere other than the picture, such as a phone's keyboard. Dropped without control.
 * It is for what is shown now: the permission prompt or lock screen `screen`, or the desktop without one. What comes
 * after another one took its place, or another stream did, was meant for the one before and is dropped. */
export function screenInput(id: string, screen?: string) {
  const p = players.get(id);
  return (lines: string[]) => {
    if (!p || players.get(id) !== p || p.prompt !== screen || p.access === "view" || !p.permissions.input) return;
    for (const line of lines) p.send(screen ? `uac ${screen} ${line}` : line);
  };
}

/** A phone or tablet: no video enhancement there, which costs battery. */
const touchDevice = () => window.matchMedia("(pointer: coarse)").matches;
/** A Mac's Command key does what Ctrl does on the computer. */
const apple = () => /Mac|iPhone|iPad/.test(navigator.userAgent);

/** The Windows key for a browser's key event. */
export const virtualKey = (e: KeyboardEvent) => apple() ? ({ 17: 91, 91: 17, 93: 17 } as Record<number, number>)[e.keyCode] ?? e.keyCode : e.keyCode;

/** Where a pointer lands on the remote screen, 0 to 10000 on each axis, for the canvas's object-fit. */
export function pointerTarget(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, width: number, height: number) {
  const scale = Math.min(rect.width / width, rect.height / height);
  const coordinate = (p: number, size: number, pixels: number) => Math.round(10000 * Math.min(1, Math.max(0, .5 + (p - size / 2) / (pixels * scale))));
  return [coordinate(clientX - rect.left, rect.width, width), coordinate(clientY - rect.top, rect.height, height)] as const;
}

/** Keyboard and mouse. Every event checks the live permissions; nothing is sent once input is revoked. */
function input(id: string, player: Player) {
  const { canvas, send } = player;
  const prefs = () => sessionSettingsFor(id);
  const allowed = () => player.access !== "view" && player.permissions.input;
  const held = new Set<number>();
  const buttons = new Set<number>();
  const shortcuts = new Set<string>();
  const key = (e: KeyboardEvent) => {
    // Ctrl+Shift+Alt+X leaves full screen. The page handles it; the computer never gets the X.
    if (e.type === "keydown" && e.code === "KeyX" && e.ctrlKey && e.shiftKey && e.altKey && document.fullscreenElement) {
      shortcuts.add(e.code);
      e.preventDefault();
      return;
    }
    if (shortcuts.has(e.code)) {
      e.preventDefault();
      if (e.type === "keyup") shortcuts.delete(e.code);
      return;
    }
    if (!allowed() || e.keyCode < 8 || e.keyCode > 254 || e.repeat || e.isComposing) return;
    e.preventDefault();
    const vk = virtualKey(e);
    if (e.type === "keydown") held.add(vk);
    else held.delete(vk);
    send((e.type === "keydown" ? "down " : "up ") + vk);
  };
  canvas.onkeydown = canvas.onkeyup = key;
  const motion = new RelativeMotion();
  document.addEventListener("pointerlockchange", motion.reset);
  canvas.onblur = () => {
    touch.cancel();
    motion.reset();
    if (allowed()) {
      for (const vk of held) send("up " + vk);
      for (const b of buttons) send("release " + b);
    }
    shortcuts.clear();
    held.clear();
    buttons.clear();
  };
  canvas.oncontextmenu = e => { if (allowed()) e.preventDefault(); };
  const point = (x: number, y: number) => {
    const [px, py] = pointerTarget(x, y, canvas.getBoundingClientRect(), ...player.size());
    send("move " + px + " " + py);
  };
  const move = (e: PointerEvent) => {
    if (!allowed()) return;
    if (document.pointerLockElement) {
      const [mx, my] = motion.move(e.movementX, e.movementY, 1);
      if (mx || my) send("relative " + mx + " " + my);
    } else {
      motion.reset();
      point(e.clientX, e.clientY);
    }
  };
  const touch = touchGestures({ point, send, allowed, wheel: down => scroll(down) });
  const scroll = (down: boolean) => send("wheel " + (down ? 1 : -1) * (prefs().invert_wheel ? 120 : -120));
  canvas.onpointermove = e => e.pointerType === "touch" ? touch.move(e) : move(e);
  canvas.onpointerdown = e => {
    // A tap must not take the focus from the phone's keyboard, which would put it away.
    const typing = e.pointerType === "touch" && document.activeElement?.hasAttribute("data-touch-keyboard");
    if (typing) e.preventDefault();
    else canvas.focus({ preventScroll: true });
    if (!allowed()) return;
    canvas.setPointerCapture(e.pointerId);
    if (e.pointerType === "touch") return touch.down(e);
    move(e);
    if (e.button >= 0 && e.button <= 4) {
      buttons.add(e.button + 1);
      send("press " + (e.button + 1));
    }
  };
  canvas.onpointerup = e => {
    if (e.pointerType === "touch") return touch.up(e);
    if (buttons.delete(e.button + 1) && allowed()) send("release " + (e.button + 1));
  };
  canvas.onpointercancel = e => e.pointerType === "touch" ? touch.cancel() : canvas.blur();
  canvas.onwheel = e => {
    if (!allowed()) return;
    e.preventDefault();
    if (e.deltaY) scroll(e.deltaY > 0);
  };
  /** Input was revoked: forget what is held. The server refuses input now, so nothing is sent. */
  return () => {
    touch.forget();
    shortcuts.clear();
    held.clear();
    buttons.clear();
    document.removeEventListener("pointerlockchange", motion.reset);
    if (document.pointerLockElement === canvas) document.exitPointerLock?.();
  };
}

const scaleClass: Record<"fit" | "native", string> = {
  fit: "block size-full touch-none object-contain",
  native: "m-auto block shrink-0 touch-none",
};

/** The saved settings with what adaptation holds laid over them, as the server reads them. */
function handshakePrefs(prefs: SessionSettings, overrides: AdaptOverrides) {
  const next = { ...prefs, ...overrides };
  if (!prefs.stream_bitrate_auto) next.stream_bitrate = Math.min(next.stream_bitrate, prefs.stream_bitrate);
  if (overrides.stream_height && prefs.stream_resolution === "fixed") next.stream_aspect = prefs.stream_aspect;
  return next;
}

/**
 * Open a stream. Resolves once the first frame is decoded and drawn, or once it waits for a locked computer. No session credentials go in URLs.
 * `requestedAccess` is the mode asked for; the server may lower it, and the intro says which it granted.
 * `onPhase` hears "approval" while the owner has to approve and "connecting" otherwise.
 */
export async function connectStream(id: string, requestedAccess: Access = "view", signal?: AbortSignal,
  onPhase?: (phase: "approval" | "connecting") => void, onGranted?: (access: Access) => void, replaceSession?: string): Promise<void> {
  let granted = requestedAccess;
  const onAccess = (access: Access) => { granted = access; onGranted?.(access); };
  try {
    await openStream(id, requestedAccess, signal, onPhase, onAccess, replaceSession);
  } catch (error) {
    if (!(error instanceof Error && "colorFallback" in error && error.colorFallback) || signal?.aborted) throw error;
    await openStream(id, granted, signal, onPhase, onAccess, replaceSession);
  }
}

async function openStream(id: string, requestedAccess: Access, signal?: AbortSignal,
  onPhase?: (phase: "approval" | "connecting") => void, onGranted?: (access: Access) => void, replaceSession?: string): Promise<void> {
  const connectionStartedAt = performance.now();
  closeStream(id);
  if (!window.VideoDecoder) return Promise.reject(new Error("This browser can't show a device's screen. Use an up-to-date Chrome, Edge, Firefox or Safari."));
  onPhase?.("connecting");
  const prefs = sessionSettingsFor(id);
  const settingsKey = videoKey(prefs);
  const savedAdapter = adapters.get(id);
  const adaptation = savedAdapter?.settingsKey === settingsKey ? savedAdapter : undefined;
  const device = deviceById(id);
  // A host that changes a running stream is adapted without reconnecting; any other is asked at the handshake.
  const liveHost = device?.health?.liveTune === true;
  const screenWidth = Math.round(innerWidth * devicePixelRatio), screenHeight = Math.round(innerHeight * devicePixelRatio);
  const decoders = await decoderReport(screenWidth, screenHeight, prefs.stream_fps || 60,
    prefs.stream_bitrate_auto ? autoBitrateKbps(screenWidth, screenHeight, streamBitratePreset(prefs)) : prefs.stream_bitrate);
  const algorithm = () => touchDevice() ? "off" : "gl-fsr1";
  const { canvas, video } = await openPipeline({ algorithm: algorithm(), videoCodec: device?.settings.video_codec ?? "h264" });
  if (signal?.aborted) { video.dispose(); throw new Error("Connection cancelled."); }
  const openedAt = performance.now();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("/api/stream/" + id);
    socket.binaryType = "arraybuffer";
    canvas.setAttribute("aria-label", "Remote desktop");
    canvas.tabIndex = 0;
    let started = false, closed = false, pending = false, keep = false;
    let interval: ReturnType<typeof setInterval> | undefined;
    let displayId = device?.settings.displayId;
    let codec = "";
    let profile: ColorProfile | undefined;
    let colorFormat: ViewerStats["colorFormat"] = "sdr";
    let awaitingKeyframe = true, decoderConfigured = false;
    let decodedWidth = 0, decodedHeight = 0, startupMs: number | undefined, hardwareDecode: boolean | undefined;
    let telemetry: TelemetrySample | undefined;
    let meter = new StreamMeter(openedAt);
    // The session page owns adaptation. A stream opened from the Connect page meets it once mounted.
    let adapter: Adapter | undefined;
    let releaseInput: (() => void) | undefined;
    let audio: AudioDecoder | undefined, output: AudioContext | undefined, gain: GainNode | undefined, nextAudio = 0;
    let timeout = setTimeout(() => finish("No picture arrived from the device.", true), 20000);
    let engineStats: { stats: EngineStats; at: number } | undefined;
    // The server lowers and then pauses a tab that stays away, by the time it was last in front, so it is told when
    // the tab goes and comes back. Only changes are sent: a new stream starts as in front.
    let throttled = false, reportedFront = true;
    let secureDesktop: SecureDesktop | null = device?.health?.secureDesktop ?? null;
    let uacPrompt: UacPrompt | null = null, permissionPrompts = false;
    let lockScreen: LockScreen | null = null, lockNeeds: LockNeeds | null = null;
    /** A frame was drawn. A session with a locked computer starts without one. */
    let drawn = false;
    let shared = false, restricted = false, participants: Participant[] | undefined, byComputer = false;
    function syncFocus() {
      const front = tabInFront();
      if (front === reportedFront || !codec || closed) return;
      reportedFront = front;
      player.send(front ? "focus 1" : "focus 0");
    }
    document.addEventListener("visibilitychange", syncFocus);
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);

    function stats(): ViewerStats {
      const t = telemetry;
      return {
        phase: "Connected", connection: "WebSocket", codec: codecNames[codec] ?? codec, decoder: "WebCodecs", colorFormat,
        resolution: decodedWidth ? `${decodedWidth} x ${decodedHeight}` : undefined,
        fps: t?.shownFps, bitrate: t ? (t.receivedKbps / 1000).toFixed(2) + " Mbps" : undefined,
        droppedFrames: t ? String(t.droppedTotal) : undefined, latencyMs: t?.rttMs,
        displayId, sessionId, access: player.access, permissions: player.permissions, audioAvailable: !!audio && player.permissions.audio,
        telemetry: t, startupMs, hardwareDecode, network: networkHint(), applied: settingsKey, liveTune: player.liveTune, throttled, shared, restricted, participants, secureDesktop, uacPrompt, permissionPrompts, lockScreen, lockNeeds,
        // A report older than a few polls is stale: the overlay closed, the host stopped answering or the display changed.
        engine: engineStats && performance.now() - engineStats.at < 5000 ? engineStats.stats : undefined,
        adapt: adapter && {
          ceilingKbps: adapter.limits.ceilingKbps, kbps: adapter.tune().kbps, peakFps: adapter.observedFps, manualCeiling: !prefs.stream_bitrate_auto,
          held: adapter.describe(), pressure: adapter.pressure,
        },
      };
    }
    function report() {
      if (started && !closed) publish(id, stats());
    }
    function sample() {
      const now = performance.now();
      if (meter.ping(now)) player.send("ping");
      // Host engine statistics while the overlay is open, for the owner: the server answers no one else.
      if (sessionSettingsFor(id).show_performance_stats && isOwnerAccount(getState().me)) player.send("stats");
      telemetry = meter.sample(now);
      video.setAlgorithm(algorithm());
      const entry = adapters.get(id);
      const current = entry?.settingsKey === settingsKey ? entry.controller : undefined;
      // Without a picture there is no size to take the limits from yet.
      if (current && current !== adapter && decodedWidth) {
        adapter = current;
        // A new adapter takes its limits from this stream. One that adapted keeps them, so steps up
        // return to where the session began. The ceiling is the server's: the automatic estimate for the picture
        // as it arrives (HDR only when the stream is HDR) or the manual bitrate, within the owner's maximum.
        if (!adapter.adapted) {
          const estimate = prefs.stream_bitrate_auto ? autoBitrateKbps(decodedWidth, decodedHeight, streamBitratePreset(prefs), colorFormat === "hdr") : prefs.stream_bitrate;
          const limit = Number(getState().server.max_allowed_bitrate) * 1000;
          adapter.limits = { ceilingKbps: limit > 0 ? Math.min(estimate, limit) : estimate, baseHeight: decodedHeight, baseFps: prefs.stream_fps };
        }
        adapter.connected(now);
      }
      if (adapter) adapter.live = player.liveTune;
      report();
      if (!adapter || !player.onRestart) return;
      const saved = sessionSettingsFor(id);
      // Latency changes the delay budget of a running stream. The preset is part of the stream's settings (videoKey),
      // so while this adapter serves the stream it is still the preset the adapter started with.
      if (videoKey(saved) === settingsKey) adapter.policy = policyFor(saved);
      if (document.hidden || throttled || secureDesktop === "locked" || videoKey(saved) !== settingsKey) {
        adapter.connected(now);
      } else if (adapter.next(telemetry, now)) {
        if (player.liveTune) player.send(tuneLine(adapter.tune()));
        else player.onRestart("adapt");
      }
    }
    function finish(reason?: string, retry = false, code?: number, colorFallback = false) {
      if (closed) return;
      closed = true;
      clearInterval(interval);
      releaseInput?.();
      resize.disconnect();
      document.removeEventListener("visibilitychange", syncFocus);
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      if (started && !keep) publish(id, { phase: "Disconnected", endedReason: retry ? undefined : reason, message: retry ? undefined : reason });
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      if (keep) socket.close(STREAM_RESTART_CLOSE);
      else socket.close();
      video.stop();
      if (audio && audio.state !== "closed") audio.close();
      void output?.close();
      if (!keep) video.dispose();
      if (players.get(id) === player) players.delete(id);
      if (!keep) canvas.remove();
      if (!started) reject(Object.assign(new Error(reason ?? "Connection cancelled."), { retry, code, colorFallback }));
    }
    const cancel = () => finish();
    const player: Player = {
      canvas, size: () => [decodedWidth || canvas.width, decodedHeight || canvas.height], settingsKey, access: requestedAccess, permissions: impliedPermissions("view"), liveTune: false,
      close(keepPicture) {
        keep = !!keepPicture;
        finish();
        if (keep) return () => { video.dispose(); canvas.remove(); };
      },
      send(line) { if (socket.readyState === WebSocket.OPEN) socket.send(line); },
      apply() {
        const s = sessionSettingsFor(id);
        const mode = s.stream_scale === "native" ? "native" : "fit";
        canvas.className = scaleClass[mode];
        canvas.style.width = mode === "native" && decodedWidth ? decodedWidth / devicePixelRatio + "px" : "";
        canvas.style.height = mode === "native" && decodedHeight ? decodedHeight / devicePixelRatio + "px" : "";
        measure();
        if (gain && output) gain.gain.setTargetAtTime(s.playback_muted ? 0 : s.playback_volume / 100, output.currentTime, 0.015);
        if (!s.playback_muted && player.permissions.audio) void output?.resume();
      },
    };
    // The GPU path draws at the size shown, read once per resize instead of once per frame.
    function measure() {
      if (!video.gpu) return;
      const s = sessionSettingsFor(id);
      const box = canvas.parentElement ?? canvas;
      const w = (box.clientWidth || innerWidth) * devicePixelRatio, h = (box.clientHeight || innerHeight) * devicePixelRatio;
      if (s.stream_scale === "native" && decodedWidth) video.resize(decodedWidth, decodedHeight);
      else video.resize(Math.round(w), Math.round(h));
    }
    const resize = new ResizeObserver(measure);
    resize.observe(canvas);

    function pictureDrawn(ms: number) {
      if (closed) return;
      meter.rendered(ms);
      if (!drawn) clearTimeout(timeout);
      drawn = true;
      if (started) return;
      startupMs = Math.round(performance.now() - connectionStartedAt);
      connected();
    }

    /** The session runs: with its first frame, or without one while the computer is locked. */
    function connected() {
      started = true;
      const now = performance.now();
      meter = new StreamMeter(now, adaptation?.rttBase);
      interval = setInterval(sample, 1000);
      meter.ping(now);
      player.send("ping");
      report();
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      resolve();
    }

    /** The computer locked or unlocked, as the server says it, with a Remote Connect that keeps the stream waiting meanwhile. */
    function lockChanged() {
      if (!codec || drawn || lockNeeds === "update") return;
      if (secureDesktop === "locked") {
        clearTimeout(timeout);
        if (!started) connected();
      } else if (started) {
        // Unlocked: the first picture comes now, or something is wrong with the stream.
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          const drop = player.onDrop;
          finish("No picture arrived from the device.", true);
          drop?.();
        }, 20000);
      }
    }

    function decoderError() {
      const failed = profile ?? codec;
      const again = failed in failedCodecs();
      noteFailedCodec(failed);
      const reason = `This browser can't play ${codecNames[codec] ?? "this"} video.`;
      // A codec the device names is kept by the server (engine-client chooseCodec), so another try fails the same way.
      const chosen = device?.settings.video_codec;
      if (!profile && chosen === codec) return finish(reason + " Set Codec to Automatic in this device's settings.");
      if (failed !== "h264" && !again) {
        if (started && player.onDrop) {
          const drop = player.onDrop;
          finish();
          return drop();
        }
        return finish(reason, true, undefined, !!profile);
      }
      finish(reason);
    }

    video.events = {
      decoded(width, height, ms) {
        if (closed) return;
        meter.decoded(ms);
        if (width === decodedWidth && height === decodedHeight) return;
        [decodedWidth, decodedHeight] = [width, height];
        canvas.dataset.decodedSize = decodedWidth + "x" + decodedHeight;
        player.apply();
      },
      drawn: pictureDrawn,
      dropped() { if (!closed) meter.drop(); },
      wantsKeyframe() { player.send("keyframe"); },
      failed(what) {
        if (what === "decode") decoderError();
        else finish("This browser couldn't draw the picture. Reload the page, then try again.");
      },
    };

    function configureDecoder(next: "sdr" | "hdr" | "444") {
      const requested = next === "444" && codec === "hevc" ? "hevc444"
        : next === "hdr" && codec === "hevc" ? "hevcHdr"
        : next === "hdr" && codec === "av1" ? "av1Hdr" : undefined;
      if (next !== "sdr" && !requested) return finish("The device sent a picture this browser can't show.");
      profile = requested;
      colorFormat = next;
      awaitingKeyframe = true;
      const config: VideoDecoderConfig = { codec: codecStrings[profile ?? codec], optimizeForLatency: true };
      decoderConfigured = true;
      video.configure(config, next === "444");
      if (closed) return;
      void VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: "prefer-hardware" })
        .then(r => { if (profile === requested) { hardwareDecode = !!r.supported; report(); } }, () => {});
    }

    function startAudio() {
      if (audio || !window.AudioDecoder || !player.permissions.audio) return;
      output = new AudioContext({ latencyHint: "interactive" });
      gain = output.createGain();
      gain.connect(output.destination);
      canvas.addEventListener("pointerdown", () => { if (!sessionSettingsFor(id).playback_muted) void output?.resume(); });
      audio = new AudioDecoder({
        error: () => { audio = undefined; report(); },
        output(data) {
          try {
            const s = sessionSettingsFor(id);
            // Muted or revoked: skip the work; the gain covers volume.
            if (s.playback_muted || !player.permissions.audio || !output || !gain || output.state !== "running") return;
            const buffer = output.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
            for (let i = 0; i < data.numberOfChannels; i++) data.copyTo(buffer.getChannelData(i), { planeIndex: i, format: "f32-planar" });
            const node = output.createBufferSource();
            node.buffer = buffer;
            node.connect(gain);
            nextAudio = Math.max(output.currentTime, nextAudio);
            if (nextAudio - output.currentTime < .2) { node.start(nextAudio); nextAudio += buffer.duration; }
          } finally { data.close(); }
        },
      });
      audio.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
      player.apply();
    }

    let sessionId: string | undefined;
    function setPermissions(next: StreamPermissions) {
      const had = player.permissions;
      player.permissions = next;
      if (had.input && !next.input) { releaseInput?.(); releaseInput = undefined; }
      if (next.input && player.access !== "view" && !releaseInput) releaseInput = input(id, player);
      if (next.audio) startAudio();
      report();
    }

    players.set(id, player);
    signal?.addEventListener("abort", cancel, { once: true });
    // The mode asked for travels with the settings; the server lowers it to what this person may use.
    const held = !liveHost ? adaptation?.controller.overrides() : undefined;
    socket.onopen = () => socket.send(JSON.stringify({
      ...handshakePrefs(prefs, held ?? {}),
      screenWidth, screenHeight, access: requestedAccess, decoders, replaceSession,
    }));
    socket.onclose = event => {
      // The tab stayed away: the stream ends and the server holds the session for this person.
      if (event.code === 4013 && started && player.onAway && !closed) {
        const away = player.onAway;
        finish();
        away();
        return;
      }
      const retry = retryable(event.code) || event.code === 4013;
      if (retry && started && player.onDrop && !closed) {
        const drop = player.onDrop;
        finish();
        drop();
        return;
      }
      finish(event.reason === "Settings are open on this computer" ? event.reason
        : replaceSession && event.code === 4009 && event.reason !== HELD_REASON ? "Someone else is connected now. Connect again to confirm replacing them." : closeReason(event.code, pending, event.reason, byComputer), retry, event.code);
    };
    // An error is always followed by close, which carries the reason.
    socket.onerror = () => {};
    socket.onmessage = event => {
      if (closed) return;
      if (typeof event.data === "string") {
        let intro;
        try { intro = JSON.parse(event.data); } catch { return finish("The device sent something this page can't read. Reload the page, then try again."); }
        if (!intro || typeof intro !== "object") return finish("The device sent something this page can't read. Reload the page, then try again.");
        if (intro.pong === true) {
          meter.pong(performance.now(), intro.hostRttMs);
          return;
        }
        if ("transfer" in intro) return transferMessage(id, socket, intro.transfer);
        if ("secureDesktop" in intro) {
          secureDesktop = intro.secureDesktop === "uac" || intro.secureDesktop === "locked" || intro.secureDesktop === "other" ? intro.secureDesktop : null;
          permissionPrompts = intro.permissionPrompts === true;
          if ("lockNeeds" in intro) {
            lockNeeds = lockNeedsValues.find(n => n === intro.lockNeeds) ?? null;
            lockChanged();
          }
          // Said on its own once the stream runs; before that it can also travel with the first message.
          if (!("codec" in intro)) return report();
        }
        if ("uacPrompt" in intro) {
          const p = intro.uacPrompt;
          const kind = p?.kind === "consent" ? "consent" : "other";
          uacPrompt = !p ? null : typeof p.id === "string" && Number.isInteger(p.version) ? { kind, id: p.id, version: p.version } : { kind };
          player.prompt = lockScreen?.id ?? uacPrompt?.id;
          return report();
        }
        if ("lockScreen" in intro) {
          const l = intro.lockScreen;
          lockScreen = l && typeof l.id === "string" && Number.isInteger(l.version) ? { id: l.id, version: l.version } : null;
          player.prompt = lockScreen?.id ?? uacPrompt?.id;
          return report();
        }
        if ("engineStats" in intro) {
          const read = readEngineStats(intro.engineStats);
          if (read) engineStats = { stats: read, at: performance.now() };
          return report();
        }
        if (intro.pending === "approval" && !codec) {
          // The owner, or the person at the computer, decides; no picture can be late until they do.
          pending = true;
          byComputer = intro.by === "computer";
          clearTimeout(timeout);
          onPhase?.("approval");
          publish(id, { phase: "Approval", message: byComputer ? "Waiting for the person at the computer to allow this." : "Waiting for someone who manages this device to approve." });
          return;
        }
        if (Number.isInteger(intro.displayId)) displayId = intro.displayId;
        if (codec) {
          if ((intro.colorFormat === "sdr" || intro.colorFormat === "hdr" || intro.colorFormat === "444")
              && intro.colorFormat !== colorFormat) configureDecoder(intro.colorFormat);
          if (typeof intro.throttled === "boolean") throttled = intro.throttled;
          if ("participants" in intro) {
            participants = readParticipants(intro.participants);
            restricted = intro.restricted === true;
            const event = typeof intro.event === "string" ? intro.event.slice(0, 120) : "";
            // Joins, leaves and hand-overs are said once, as they happen.
            if (event) toasts.add({ title: event, timeout: 4000 });
          }
          if ("permissions" in intro) {
            if (isAccess(intro.access)) {
              player.access = intro.access;
              onGranted?.(intro.access);
            }
            const next = readPermissions(intro.permissions, player.access);
            if (!next) return finish("The device sent something this page can't read. Reload the page, then try again.");
            setPermissions(next);
          }
          return report();
        }
        const permissions = isAccess(intro.access) ? readPermissions(intro.permissions, intro.access) : undefined;
        // The server never grants more than was asked for.
        if (!isAccess(intro.access) || !accessAtMost(intro.access, requestedAccess) || !permissions || typeof intro.codec !== "string" || !Object.hasOwn(codecStrings, intro.codec))
          return finish("The device sent something this page can't read. Reload the page, then try again.");
        if (pending) {
          pending = false;
          onPhase?.("connecting");
          publish(id, { phase: "Connecting", message: "Starting the stream." });
          timeout = setTimeout(() => finish("No picture arrived from the device.", true), 20000);
        }
        player.access = intro.access;
        if (typeof intro.sessionId === "string") sessionId = intro.sessionId;
        player.liveTune = intro.liveTune === true;
        shared = intro.shared === true;
        onGranted?.(intro.access);
        codec = intro.codec;
        setPermissions(permissions);
        // A stream that reconnects in the middle of an adapted one starts at full quality: ask for the lowered one again.
        const kept = adapters.get(id);
        if (player.liveTune && kept?.settingsKey === settingsKey && kept.controller.adapted) player.send(tuneLine(kept.controller.tune()));
        syncFocus();
        return;
      }
      const bytes = new Uint8Array(event.data);
      // File bytes (FRAME_DOWN) don't belong in a stream: files go through the Files tab. Offers are declined.
      if (bytes[0] === 0x11) return;
      const timestamp = Math.round(performance.now() * 1000);
      const data = bytes.subarray(1);
      if (bytes[0] === 3) {
        if (audio && player.permissions.audio) audio.decode(new EncodedAudioChunk({ type: "key", timestamp, data }));
      } else if (codec && (bytes[0] === 1 || bytes[0] === 2) && (!awaitingKeyframe || bytes[0] === 1)) {
        if (!decoderConfigured) configureDecoder("sdr");
        if (closed) return;
        awaitingKeyframe = false;
        meter.arrived(data.byteLength, timestamp / 1000, video.queued);
        video.decode(event.data, bytes[0] === 1, timestamp, telemetry?.receivedFps || 60);
      }
    };
  });
}

const MAX_RETRIES = 8; // 1, 2, 4, 8 then 15 seconds apart: about a minute and a quarter, before the Reconnect button
/** The pause button for a stream whose tab stayed away: set while mounted, called by the status overlay. */
const resumers = new Map<string, () => void>();

/** Resume a stream the server paused because its tab was in the background. */
export function resumeStream(id: string) {
  resumers.get(id)?.();
}

/**
 * Show the stream of `id` in `el`, reconnecting after drops and when adaptation or the person changes
 * settings. Retries ask for at most the mode the server last granted.
 */
export function mountStream(id: string, el: HTMLElement, requestedAccess: Access = "view") {
  const controller = new AbortController();
  let attached: Player | undefined;
  let alive = true, timer: ReturnType<typeof setTimeout> | undefined;
  let requested = requestedAccess;
  let restarting: "adapt" | "settings" | undefined;
  // The server ended the stream because this tab stayed away. Nothing reconnects until the person is back.
  let paused = false;
  // The retry waiting for its turn, so coming back online starts it at once instead of at the end of the backoff.
  let retryNow: (() => void) | undefined;
  let previousDisplay: number | undefined;
  // The previous stream's picture, kept on screen while a restart connects.
  let leftover: (() => void) | void;
  const fresh = (settingsKey: string) => adapters.set(id, { settingsKey, controller: new Adapter({ ceilingKbps: 0, baseHeight: 0, baseFps: 0 }, policyFor(sessionSettingsFor(id))) });
  const clear = () => {
    el.replaceChildren();
    leftover?.();
    leftover = undefined;
  };
  const status = (phase: ViewerPhase, message: string) => publish(id, { ...(getState().streamStats[id] as ViewerStats | undefined), phase, message });
  const attach = () => {
    const player = players.get(id);
    if (!alive || !player) return;
    if (adapters.get(id)?.settingsKey !== player.settingsKey) fresh(player.settingsKey);
    attached = player;
    restarting = undefined;
    // Never ask for more than the server granted last time.
    if (accessAtMost(player.access, requested)) requested = player.access;
    player.onDrop = () => {
      requested = player.access;
      const adapter = adapters.get(id);
      if (adapter) adapter.rttBase = undefined;
      schedule(1);
    };
    player.onAway = () => {
      requested = player.access;
      paused = true;
      clear();
      publish(id, { phase: "Paused", message: "Paused while this tab was in the background. It resumes when you come back." });
      if (tabInFront()) resume();
    };
    player.onRestart = reason => {
      requested = player.access;
      if (!alive || restarting) return;
      restarting = reason;
      const current = getState().streamStats[id] as ViewerStats | undefined;
      previousDisplay = current?.displayId;
      const adapter = adapters.get(id);
      if (reason === "settings") fresh(videoKey(sessionSettingsFor(id)));
      else if (adapter) adapter.rttBase = current?.telemetry?.rttBaseMs;
      status("Adapting", reason === "adapt" ? "Adjusting the stream to this connection." : "Applying your stream settings.");
      leftover = player.close(true);
      run(0);
    };
    const focusPicture = document.activeElement === document.body || el.contains(document.activeElement);
    el.replaceChildren(player.canvas);
    leftover?.();
    leftover = undefined;
    player.apply();
    if (focusPicture) player.canvas.focus();
    const current = getState().streamStats[id] as ViewerStats | undefined;
    if (previousDisplay !== undefined && previousDisplay !== current?.displayId) selectDisplay(id, String(previousDisplay));
    previousDisplay = undefined;
  };
  const schedule = (attempt: number) => {
    if (!alive) return;
    clear();
    publish(id, { phase: "Reconnecting", message: `Connection lost. Reconnecting… (attempt ${attempt} of ${MAX_RETRIES})` });
    retryNow = () => run(attempt);
    timer = setTimeout(() => run(attempt), Math.min(1000 * 2 ** (attempt - 1), 15000));
  };
  // Back in front after the server paused the stream: a new stream for the same person, device and access level.
  const resume = () => {
    if (!alive || !paused) return;
    paused = false;
    publish(id, { phase: "Reconnecting", message: "Resuming…" });
    run(0);
  };
  const inFront = () => { if (paused && tabInFront()) resume(); };
  const online = () => retryNow?.();
  document.addEventListener("visibilitychange", inFront);
  window.addEventListener("focus", inFront);
  window.addEventListener("online", online);
  resumers.set(id, resume);
  const run = (attempt: number) => {
    if (!alive) return;
    clearTimeout(timer);
    retryNow = undefined;
    const settingsKey = videoKey(sessionSettingsFor(id));
    if (adapters.get(id)?.settingsKey !== settingsKey) fresh(settingsKey);
    connectStream(id, requested, controller.signal, phase => {
      if (phase === "approval") clear();
    }, access => { requested = access; }).then(attach, async (e: Error & { retry?: boolean; code?: number }) => {
      if (!alive) return;
      // A restart can reach the server before it has let go of the stream it replaces.
      if (restarting && e.code === 4009 && attempt < 3) {
        timer = setTimeout(() => run(attempt + 1), 750);
        return;
      }
      restarting = undefined;
      // Browsers expose an HTTP upgrade refusal as 1006, just like a network failure.
      if (e.retry && e.code === 1006) {
        try {
          const response = await fetch("/api/dashboard", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
          if (response.status === 401 || response.status === 403 ||
              (response.ok && !(await response.json()).devices.some((d: { id: string }) => d.id === id))) {
            e = new Error(closeReason(4003));
          }
        } catch { /* The dashboard may still be offline. */ }
        if (!alive) return;
      }
      if (e.retry && attempt < MAX_RETRIES) schedule(attempt + 1);
      else {
        clear();
        // Out of retries: the stream ended for good and the page offers a Reconnect button.
        const message = e.retry ? `Couldn't reconnect after ${MAX_RETRIES} tries. ${e.message}` : e.message;
        publish(id, { phase: "Disconnected", endedReason: message, message, retryable: !!e.retry });
      }
    });
  };
  // Connect resolves before the session page mounts. Preserve a terminal close in that gap.
  const previous = getState().streamStats[id] as ViewerStats | undefined;
  if (players.has(id)) attach();
  else if (previous?.endedReason) publish(id, { phase: "Disconnected", endedReason: previous.endedReason, message: previous.endedReason });
  else {
    publish(id, { phase: "Connecting", message: "Connecting" });
    run(0);
  }
  return () => {
    alive = false;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", inFront);
    window.removeEventListener("focus", inFront);
    window.removeEventListener("online", online);
    if (resumers.get(id) === resume) resumers.delete(id);
    controller.abort();
    adapters.delete(id);
    leftover?.();
    attached?.close();
    players.get(id)?.close();
  };
}
