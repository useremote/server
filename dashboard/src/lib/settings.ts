// What draws the settings controls. Keys and defaults come from types.ts.

import type { SettingValue } from "./types.js";
import { automatic, OVERRIDE_KEYS, overrideNote, type LiveStream } from "./stream-policy.ts";

type Option = [value: SettingValue, label: string];

export type TimeUnit = "s" | "min" | "h";
/** Seconds in each unit a duration can be shown in. */
export const UNIT_SECONDS: Record<TimeUnit, number> = { s: 1, min: 60, h: 3600 };

export interface Field {
  key: string;
  label: string;
  /** Always shown under the label. Keep for security effects, dependencies and disruptive changes. */
  help?: string;
  /** Extra help behind an info button next to the label. */
  tip?: string;
  section: string;
  control: "switch" | "select" | "number" | "text";
  /**
   * How the value is drawn, when a plain control would not do. The stored value and its validation stay those of
   * `control`, so older saved files and clients keep working.
   * duration: a number in `unit` (s or min) with a unit picker; `off` adds Never.
   * size-limit: "WxH" text, "0x0" meaning Unlimited, as a picker with width and height inputs.
   * resolution: stream_resolution with its custom width and height on the same row.
   * bitrate: Automatic or a custom number, which also sets stream_bitrate_auto.
   * enhancement: Off or an algorithm, which sets video_enhancement and video_enhancement_algo together.
   * display: the device's displays, with -1 as the primary display.
   */
  ui?: "duration" | "size-limit" | "resolution" | "bitrate" | "enhancement" | "display";
  /** Choices of a select. */
  options?: Option[];
  /** A number: the allowed whole values, shown divided by `scale` and followed by `unit`. */
  min?: number;
  max?: number;
  step?: number;
  scale?: number;
  unit?: string;
  /** A duration's units on offer, smallest first. */
  units?: TimeUnit[];
  /** A value outside min and max that the control offers by name, such as 0 for Never. Stored as is. */
  off?: { value: number; label: string };
  /** Other keys this control sets. Reset and "differs from default" look at them too. */
  with?: string[];
  placeholder?: string;
  maxLength?: number;
  /** The control is only shown while this other key of the same scope has this value. */
  when?: { key: string; is: SettingValue | SettingValue[] };
  /** The browser has to offer this, or the control stays off and says why. */
  needs?: "tearing" | "microphone";
  /** Never drawn on its own. The server still accepts it: adaptation, or another field's control, sets it. */
  hidden?: boolean;
  /** Values a select still accepts but does not list. */
  accepts?: string[];
  /** Kept for older callers. Settings no longer fold anything away. */
  advanced?: boolean;
  /** A select that ends in Custom: any whole number in this range is accepted too. */
  custom?: { min: number; max: number; unit: string };
}

const on = (key: string, is: SettingValue | SettingValue[]) => ({ key, is });
export const FPS_PRESETS = [24, 30, 48, 50, 60, 75, 90, 100, 120, 144, 165, 240];
const fps: Option[] = [[0, "Automatic"], ...FPS_PRESETS.map((n): Option => [n, `${n} fps`])];
const codec: Option[] = [["auto", "Automatic"], ["h264", "H.264"], ["hevc", "HEVC"], ["av1", "AV1"]];
const autoOff: Option[] = [[true, "Automatic"], [false, "Off"]];
/** Common sizes. Each one is sent as that exact width and height. */
export const commonSizes: Option[] = ["854x480", "1280x720", "1366x768", "1600x900", "1920x1080", "1920x1200", "2560x1080", "2560x1440", "2560x1600", "3440x1440", "3840x2160"]
  .map((size): Option => [size, size.replace("x", " × ")]);
export const SIZE_MIN = 360;
export const SIZE_MAX = 4096;
/** The algorithms behind Video enhancement. "auto" lets the viewer pick. */
export const ENHANCEMENTS: Option[] = [["auto", "Automatic"], ["gl-mwsr", "MWSR"], ["gl-mwsr-q", "MWSR quality"], ["gl-fsr1", "FSR 1"], ["gl-nis", "NIS"], ["gl-sgsr", "SGSR"]];
const adaptTip = "Lowers and raises bitrate, size and frame rate as the connection allows, in the order the preset sets. Hosts that can't change a running stream reconnect briefly on each change.";
/** Streaming is automatic. The preset says what to keep when something has to give (stream-policy.ts). */
export const PRESET_OPTIONS: Option[] = [["performance", "Performance"], ["balanced", "Balanced"], ["quality", "Quality"]];
export const PRESET_HELP: Record<string, string> = {
  performance: "Keeps frame rate high and delay low. Lowers sharpness first.",
  balanced: "Keeps a sharp picture and smooth motion in balance.",
  quality: "Keeps the picture sharp. Lowers frame rate first.",
};
const presetTip = "Automatic settings follow this. Performance stays at 1080p or less and never drops below 60 fps. Quality keeps at least 1080p and gives up frame rate first.";
const latencyTip = "Lowest lowers bitrate at the first sign of added delay, whatever the preset.";
/** The settings Automatic picks, each of which the person may set by hand (stream-policy.ts AUTOMATIC). */
export const QUALITY = "Quality";
export const ADVANCED = "Advanced";
const pictureFields: Field[] = [
  { section: QUALITY, key: "stream_preset", label: "Optimize for", tip: presetTip, control: "select", options: PRESET_OPTIONS,
    /** Saved before presets were priorities. Read as the preset its bitrate followed (stream-policy.ts). */ accepts: ["custom"] },
  { section: QUALITY, ui: "resolution", with: ["stream_custom_width", "stream_custom_height"], key: "stream_resolution", label: "Resolution", control: "select", options: [["device", "Automatic"], ...commonSizes, ["custom", "Custom"]],
    /** Saved by older versions, or set by adaptation. Still accepted. */ accepts: ["fixed", "auto", "auto-perf", "auto-balanced"] },
  { section: QUALITY, hidden: true, key: "stream_aspect", label: "Aspect ratio", control: "select", options: ["auto", "16:9", "16:10", "21:9", "4:3", "3:2", "32:9", "5:4"].map(r => [r, r]) },
  { section: QUALITY, hidden: true, key: "stream_height", label: "Height", control: "select", options: [720, 1080, 1440, 2160].map(h => [h, `${h} px`]) },
  { section: QUALITY, hidden: true, key: "stream_custom_width", label: "Width", control: "number", min: SIZE_MIN, max: SIZE_MAX, step: 1, unit: "px", when: on("stream_resolution", "custom") },
  { section: QUALITY, hidden: true, key: "stream_custom_height", label: "Height", control: "number", min: SIZE_MIN, max: SIZE_MAX, step: 1, unit: "px", when: on("stream_resolution", "custom") },
  { section: QUALITY, key: "stream_fps", label: "Frame rate", control: "select", options: fps, custom: { min: 1, max: 240, unit: "fps" } },
  { section: QUALITY, hidden: true, key: "stream_bitrate_auto", label: "Automatic bitrate", control: "switch" },
  { section: QUALITY, ui: "bitrate", with: ["stream_bitrate_auto"], key: "stream_bitrate", label: "Bitrate", tip: "A bitrate you set is the most the stream uses. Adaptation can still lower it.", control: "number", min: 1, max: 150, step: 1, scale: 1000, unit: "Mbps" },
  { section: QUALITY, key: "stream_latency", label: "Latency", tip: latencyTip, control: "select", options: [["auto", "Automatic"], ["lowest", "Lowest"]] },
  { section: ADVANCED, key: "stream_adaptive", label: "Adapt to the connection", tip: adaptTip, control: "switch" },
];

/** Whether `value` is one this select knows, including values kept for older settings. */
export function allows(field: Field, value: unknown) {
  if (field.custom && typeof value === "number" && Number.isInteger(value) && value >= field.custom.min && value <= field.custom.max) return true;
  return !!field.options?.some(([id]) => id === value) || !!field.accepts?.includes(value as string);
}

const hiddenTabTip = "A background tab first gets a lighter stream, then a paused one, then lets the device go. Each step must come after the one before.";

export const globalFields: Field[] = [
  { section: "General", key: "instance_name", label: "Server name", control: "text", maxLength: 32, placeholder: "This computer's name" },
  { section: "General", key: "native_host_enabled", label: "Allow desktop streaming", help: "Turning this off ends active streams.", control: "switch" },
  { section: "General", key: "check_updates", label: "Check for updates", control: "switch" },
  { section: "General", key: "reverify_minutes", label: "Ask for passkey again after", help: "Sensitive actions skip the prompt for this long after you confirm.", control: "select",
    options: [[0, "Every time"], [1, "1 minute"], [5, "5 minutes"], [15, "15 minutes"]] },

  { section: "Sessions", ui: "duration", key: "session_idle_timeout_minutes", label: "End idle sessions after", tip: "View-only sessions never time out.", control: "number", min: 1, max: 1440, unit: "min", units: ["min", "h"], off: { value: 0, label: "Never" } },
  { section: "Sessions", ui: "duration", key: "focus_throttle_after_seconds", label: "Lower quality of hidden tabs after", tip: hiddenTabTip, control: "number", min: 5, max: 300, unit: "s", units: ["s", "min"] },
  { section: "Sessions", ui: "duration", key: "focus_pause_after_seconds", label: "Pause hidden tabs after", tip: "Ends the live stream but keeps the session for that person.", control: "number", min: 15, max: 1800, unit: "s", units: ["s", "min"] },
  { section: "Sessions", ui: "duration", key: "focus_release_after_minutes", label: "Free the device after", tip: "Ends the held session so others can connect. Never applies to the Owner.", control: "number", min: 1, max: 120, unit: "min", units: ["min", "h"] },

  { section: "Stream limits", ui: "size-limit", key: "max_allowed_stream_resolution", label: "Maximum resolution", control: "text", maxLength: 11 },
  { section: "Stream limits", key: "max_allowed_frame_rate", label: "Maximum frame rate", control: "select", options: [[0, "Unlimited"], [30, "30 fps"], [60, "60 fps"], [120, "120 fps"]], custom: { min: 1, max: 240, unit: "fps" } },
  { section: "Stream limits", key: "max_allowed_bitrate", label: "Maximum bitrate", control: "select", options: [[0, "Unlimited"], [10, "10 Mbps"], [20, "20 Mbps"], [50, "50 Mbps"], [100, "100 Mbps"]], custom: { min: 1, max: 250, unit: "Mbps" } },
];

export const personalFields: Field[] = [
  { section: "General", key: "theme", label: "Theme", control: "select", options: [["system", "System"], ["light", "Light"], ["dark", "Dark"]] },
  { section: "General", key: "check_updates", label: "Show available updates", control: "switch" },
  { section: "General", key: "fullscreen_on_start", label: "Start sessions in full screen", control: "switch" },
];

export const deviceFields: Field[] = [
  { section: "Picture", ui: "display", key: "displayId", label: "Display", control: "number", min: -1, max: 65535 },
  { section: "Picture", key: "focus_throttle", label: "Lower quality in hidden tabs", tip: "Lowers the stream while a viewer's tab is in the background, pauses it, then frees the device. The timings are in server settings.", control: "switch" },
  {
    section: "Sound",
    key: "audio_source",
    label: "Stream sound from",
    tip: "The app in focus needs Windows 11.",
    control: "select",
    options: [["all", "Everything"], ["focused", "The app in focus"]],
  },
  { section: "Sound", key: "mute_host_audio", label: "Mute the computer while streaming", control: "switch" },
  { section: ADVANCED, key: "video_codec", label: "Codec", tip: "Automatic picks what this computer encodes and each browser decodes in hardware, and moves on from a codec that failed in a browser.", control: "select", options: codec },
  { section: ADVANCED, key: "hdr_enabled", label: "HDR", tip: "Uses 10-bit video when the host display is in HDR.", control: "select", options: autoOff },
  { section: ADVANCED, key: "chroma_444_enabled", label: "Full colour detail (4:4:4)", tip: "Keeps fine colour detail on SDR streams.", control: "select", options: autoOff },
  { section: ADVANCED, key: "encoder_gpu", label: "Graphics card for video", tip: "Which graphics card (GPU) prepares the picture. Automatic uses the one your display is on. Any other one is slower.", control: "select", options: [["auto", "Automatic"]] },
  { section: ADVANCED, key: "native_video_pipeline", label: "Video pipeline", tip: "How Windows hands the picture to the graphics card. Change it only if the picture has problems.", control: "select", options: [["auto", "Automatic"], ["d3d11", "Direct3D 11"], ["d3d12", "Direct3D 12"]] },
  { section: ADVANCED, key: "intra_refresh", label: "Intra refresh", tip: "Refreshes the picture in stripes instead of whole keyframes, which smooths bitrate spikes.", control: "switch" },
  { section: ADVANCED, key: "governor_floor_percent", label: "Lowest bitrate", tip: "How far the encoder may lower the bitrate when the connection struggles, as a share of the target.", control: "number", min: 1, max: 100, unit: "%" },
  { section: ADVANCED, key: "native_tuning", label: "Encoder tuning", tip: "Comma-separated key=value pairs. Keys: gpu, preset, tu, vbv, dpb, winbrc, nvminqp.", placeholder: "preset=3,vbv=2", control: "text", maxLength: 160 },
];

export const sessionFields: Field[] = [
  ...pictureFields.filter(f => f.section === QUALITY),
  { section: "Video", key: "stream_scale", label: "Scaling", control: "select", options: [["fit", "Fit to window"], ["fill", "Fill window"], ["native", "Actual size"]] },
  { section: "Video", ui: "enhancement", with: ["video_enhancement_algo"], key: "video_enhancement", label: "Video enhancement", tip: "Upscales and sharpens the picture in this browser.", control: "select", options: [["on", "On"], ["off", "Off"]] },
  { section: "Video", hidden: true, key: "video_enhancement_algo", label: "Enhancement algorithm", control: "select", options: ENHANCEMENTS, when: on("video_enhancement", "on") },
  { section: "Video", key: "show_performance_stats", label: "Show performance statistics", control: "switch" },

  { section: "Sound", key: "playback_volume", label: "Volume", control: "number", min: 0, max: 100, step: 1, unit: "%" },
  { section: "Sound", key: "playback_muted", label: "Mute in this browser", control: "switch" },

  { section: "Keyboard and mouse", key: "mouse_sensitivity", label: "Mouse sensitivity", tip: "Applies while the mouse is locked.", control: "number", min: 0.1, max: 3, step: 0.1, unit: "×" },
  { section: "Keyboard and mouse", key: "invert_wheel", label: "Reverse scrolling", control: "switch" },
  { section: "Keyboard and mouse", key: "cmd_ctrl_swap", label: "Swap Cmd and Ctrl", control: "switch" },
  { section: "Keyboard and mouse", key: "fullscreen_all_keys", label: "Send every key in full screen", control: "switch" },
  { section: "Keyboard and mouse", key: "hide_fs_handle", label: "Hide the full screen handle", control: "switch" },
  ...pictureFields.filter(f => f.section === ADVANCED),
  { section: ADVANCED, key: "tearing_enabled", label: "Allow tearing", tip: "Shows frames sooner, which can split the picture for a moment.", control: "switch", needs: "tearing" },
  { section: ADVANCED, key: "power_save", label: "Power saving", tip: "Turns off video enhancement and trades a little latency for lower power use.", control: "switch" },
];

/** The fields a person sees. */
export const shown = (fields: Field[]) => fields.filter(f => !f.hidden);


/** Whether `field` is live given the other values of its scope. */
export function isActive(field: Field, values: Record<string, SettingValue>): boolean {
  if (!field.when) return true;
  const is = field.when.is;
  return Array.isArray(is) ? is.includes(values[field.when.key]) : values[field.when.key] === is;
}

/** Fields grouped by section, in order. */
export function sectionsOf(fields: Field[]): { title: string; fields: Field[] }[] {
  const out: { title: string; fields: Field[] }[] = [];
  for (const f of fields) {
    const s = out.find((x) => x.title === f.section) ?? out[out.push({ title: f.section, fields: [] }) - 1];
    s.fields.push(f);
  }
  return out;
}

/** The keys one field's control sets: its own and those it carries along. */
export const fieldKeys = (field: Field) => [field.key, ...(field.with ?? [])];

/** The keys of `fields` whose value differs from `defaults`. Keys with no default are never listed. */
export function differingKeys(fields: Field[], values: Record<string, SettingValue>, defaults: Record<string, SettingValue>): string[] {
  return fields.flatMap(fieldKeys).filter(k => Object.hasOwn(defaults, k) && values[k] !== defaults[k]);
}

/**
 * One setting changed. A preset only steers Automatic, so choosing one leaves every manual value as it is, and a manual
 * value leaves the preset. The engine's bitrate profile follows the preset.
 */
export function changeSetting<T extends Record<string, SettingValue>>(current: T, key: string, value: SettingValue): T {
  const next: Record<string, SettingValue> = { ...current, [key]: value };
  if (key === "stream_preset" && "stream_bitrate_preset" in next) next.stream_bitrate_preset = value;
  return next as T;
}

/** The line beside each setting Automatic picks: what it picked, or Manual. */
export function overrideNotes(values: Record<string, unknown>, live?: LiveStream): Record<string, string> {
  return Object.fromEntries(OVERRIDE_KEYS.map(k => [k, overrideNote(k, values, live)]));
}

/** "Reset to automatic" for a section of stream settings: every override back to Automatic, the preset kept. */
export const automaticReset = {
  label: "Reset to automatic",
  description: "Resolution, frame rate, bitrate and latency go back to Automatic. Optimize for stays as it is.",
  entries: automatic(),
};
