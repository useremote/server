// What the stream preset means. Streaming is automatic by default: resolution, frame rate, bitrate and how quickly the
// viewer reacts to a struggling connection are picked for the person. The preset says what to protect when something
// has to give. Performance keeps the frame rate and the delay low, Quality keeps the picture sharp, Balanced is the
// behavior of before presets. A manual value (resolution, frame rate, bitrate, latency) replaces only its own part of
// Automatic. Pure, so Node tests can drive every rule.

import { isStreamPreset, presetMaxHeight, STREAM_PRESETS, type StreamPreset } from "@remote/engine-client";

export type Pressure = "network" | "decoder";
export type Knob = "bitrate" | "resolution" | "fps";
export type Preset = StreamPreset;
export const PRESETS = STREAM_PRESETS;
export const isPreset = isStreamPreset;
export const DEFAULT_PRESET: Preset = "balanced";

export interface Policy {
  preset: Preset;
  /** What adaptation lowers first under each kind of pressure. */
  order: Record<Pressure, Knob[]>;
  /** Added round trip above the path's own, in ms, that counts as a queueing network. */
  queueBudgetMs: number;
  /** Added round trip under which a second counts as quiet, so adaptation may step back up. */
  quietMs: number;
  /** Of the last six seconds, how many must show one pressure to step down. */
  downAfter: number;
  /** Lowest height adaptation may reach. A stream that starts lower is never made smaller. */
  minHeight: number;
  /** Lowest frame rate adaptation may ask for. */
  minFps: number;
  /** Automatic resolution's ceiling in lines, 0 for the viewer's screen (engine-client presetMaxHeight). */
  autoMaxHeight: number;
}

const POLICIES: Record<Preset, Omit<Policy, "preset" | "autoMaxHeight">> = {
  // A queueing network gets fewer bits first. A struggling decoder gets fewer pixels. The frame rate goes last and
  // never under 60: smoothness and delay are what this preset is for.
  performance: {
    order: { network: ["bitrate", "resolution", "fps"], decoder: ["resolution", "bitrate", "fps"] },
    queueBudgetMs: 100, quietMs: 40, downAfter: 3, minHeight: 720, minFps: 60,
  },
  // The behavior of before presets.
  balanced: {
    order: { network: ["bitrate", "resolution", "fps"], decoder: ["resolution", "fps", "bitrate"] },
    queueBudgetMs: 150, quietMs: 60, downAfter: 4, minHeight: 720, minFps: 30,
  },
  // Sharpness first: the frame rate gives way before the resolution, which stays at 1080 lines or more.
  quality: {
    order: { network: ["bitrate", "fps", "resolution"], decoder: ["fps", "bitrate", "resolution"] },
    queueBudgetMs: 250, quietMs: 100, downAfter: 4, minHeight: 1080, minFps: 30,
  },
};

/** Latency: Automatic follows the preset. Lowest reacts to the first sign of queueing, whatever the preset. */
export const LATENCIES = ["auto", "lowest"] as const;
export type Latency = typeof LATENCIES[number];

/** The preset these settings name. "custom", from before presets were priorities, is Balanced. */
export function presetOf(settings: Record<string, unknown>): Preset {
  return isPreset(settings.stream_preset) ? settings.stream_preset : DEFAULT_PRESET;
}

export function policyFor(settings: Record<string, unknown>): Policy {
  const preset = presetOf(settings);
  const policy: Policy = { preset, ...POLICIES[preset], autoMaxHeight: presetMaxHeight(preset) };
  if (settings.stream_latency === "lowest")
    Object.assign(policy, { queueBudgetMs: Math.min(policy.queueBudgetMs, 60), quietMs: Math.min(policy.quietMs, 25), downAfter: 3 });
  return policy;
}

/**
 * Settings saved before presets were priorities, brought forward. A preset used to be a set of values, and changing
 * one of them made it Custom. Now each value is either Automatic or the person's own, and the preset only steers
 * Automatic. Custom becomes the preset its bitrate still followed, else Balanced, and keeps every value it had: those
 * show as Manual. Engine resolution rules ("auto", "auto-perf", "auto-balanced") become Automatic, and "auto-perf"
 * keeps its intent as Performance when no preset was named. Returns a new object only when something changed.
 */
export function migrateStreamSettings<T extends Record<string, unknown>>(raw: T): T {
  const out: Record<string, unknown> = { ...raw };
  let changed = false;
  if (out.stream_preset === "custom" || (out.stream_preset !== undefined && !isPreset(out.stream_preset))) {
    out.stream_preset = isPreset(out.stream_bitrate_preset) ? out.stream_bitrate_preset : DEFAULT_PRESET;
    changed = true;
  }
  if (typeof out.stream_resolution === "string" && out.stream_resolution.startsWith("auto")) {
    if (out.stream_resolution === "auto-perf" && out.stream_preset === undefined) out.stream_preset = "performance";
    out.stream_resolution = "device";
    changed = true;
  }
  return changed ? (out as T) : raw;
}

// ---------- Automatic or Manual ----------

/** The settings the person may take over from Automatic, with what Automatic stores for each. */
export const AUTOMATIC: Record<string, Record<string, unknown>> = {
  stream_resolution: { stream_resolution: "device" },
  stream_fps: { stream_fps: 0 },
  stream_bitrate: { stream_bitrate_auto: true },
  stream_latency: { stream_latency: "auto" },
};
export const OVERRIDE_KEYS = Object.keys(AUTOMATIC);

/** Whether a setting is the person's own. Automatic values are the defaults of a fresh install. */
export function isManual(key: string, settings: Record<string, unknown>) {
  if (key === "stream_bitrate") return settings.stream_bitrate_auto === false;
  const auto = AUTOMATIC[key];
  return !!auto && settings[key] !== auto[key];
}

/** The settings that put every override back to Automatic. The preset stays. */
export function automatic(): Record<string, string | number | boolean> {
  return Object.assign({}, ...Object.values(AUTOMATIC));
}

/** What the stream uses now, when it runs, for the notes beside each setting. */
export interface LiveStream {
  /** "2560 x 1440" */
  resolution?: string;
  /** The highest frame rate the stream has reached. */
  fps?: number;
  /** The stream's bitrate ceiling, and what adaptation holds it at when lowered, in kbps. */
  ceilingKbps?: number;
  adaptedKbps?: number;
}

const presetName: Record<Preset, string> = { performance: "Performance", balanced: "Balanced", quality: "Quality" };
export const presetLabel = (p: Preset) => presetName[p];

/** One line under each overridable setting: Automatic and what it picked, or Manual. */
export function overrideNote(key: string, settings: Record<string, unknown>, live?: LiveStream): string {
  if (isManual(key, settings)) return key === "stream_latency" ? "Manual, reacts to the first sign of delay" : "Manual";
  const policy = policyFor(settings);
  switch (key) {
    case "stream_resolution":
      if (live?.resolution) return `Automatic, streaming ${live.resolution.replace(" x ", " × ")}`;
      return policy.autoMaxHeight ? `Automatic, this screen up to ${policy.autoMaxHeight}p` : "Automatic, matches this screen";
    case "stream_fps":
      return live?.fps ? `Automatic, up to ${Math.round(live.fps)} fps` : "Automatic, matches the display";
    case "stream_bitrate": {
      const mbps = (kbps: number) => `${Math.round(kbps / 1000)} Mbps`;
      if (live?.adaptedKbps && live.ceilingKbps && live.adaptedKbps < live.ceilingKbps) return `Automatic, ${mbps(live.adaptedKbps)} for this connection`;
      if (live?.ceilingKbps) return `Automatic, up to ${mbps(live.ceilingKbps)}`;
      return "Automatic, from the picture size";
    }
    case "stream_latency":
      return `Automatic, steps down after ${policy.queueBudgetMs} ms of added delay`;
  }
  return "";
}
