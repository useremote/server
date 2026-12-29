// Rules shared by the viewer and the dashboard server for streams the person is not looking at, and for the
// live quality line that carries bitrate, frame rate and picture size to a running stream. Pure: no DOM, no
// sockets and no clock of its own, so Node tests can drive every rule.
//
// A tab that is hidden or unfocused goes through four stages, timed from the moment it was last in front:
//   active     the stream runs as the person set it.
//   throttled  after `throttleMs`: a few frames a second at half size, back the moment the tab returns.
//   paused     after `pauseMs`: the live stream ends, and the session is held for that person alone.
//   released   after `releaseMs`: the hold ends and the device is free. Never for the Owner.
// The computer can turn off the lowering, and the pause and release, for its own streams (devices.ts focusCheck).

/** The close reason the server gives a stream refused because its device is held for someone else (devices.ts). */
export const HELD_REASON = "Held for someone who stepped away";

export interface FocusTimings {
  throttleMs: number;
  pauseMs: number;
  releaseMs: number;
}

export type FocusStage = "active" | "throttled" | "paused" | "released";

/** The owner's three timings, in the units the settings show, and the limits each may take. */
export const FOCUS_SETTINGS = {
  throttle: { key: "focus_throttle_after_seconds", min: 5, max: 300, def: 15, unit: 1000 },
  pause: { key: "focus_pause_after_seconds", min: 15, max: 1800, def: 60, unit: 1000 },
  release: { key: "focus_release_after_minutes", min: 1, max: 120, def: 5, unit: 60_000 },
} as const;

export const FOCUS_DEFAULTS: FocusTimings = {
  throttleMs: FOCUS_SETTINGS.throttle.def * FOCUS_SETTINGS.throttle.unit,
  pauseMs: FOCUS_SETTINGS.pause.def * FOCUS_SETTINGS.pause.unit,
  releaseMs: FOCUS_SETTINGS.release.def * FOCUS_SETTINGS.release.unit,
};

const whole = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback;

/**
 * The timings the owner saved, each held to its limits and in order: throttle, then pause, then release. A value
 * outside its limits, or out of order, falls back to the default for that step and is then lifted past the one
 * before it, so a bad file never turns the stages upside down.
 */
export function focusTimings(server: Record<string, unknown>): FocusTimings {
  const s = FOCUS_SETTINGS;
  const throttle = whole(server[s.throttle.key], s.throttle.min, s.throttle.max, s.throttle.def) * s.throttle.unit;
  const pause = Math.max(whole(server[s.pause.key], s.pause.min, s.pause.max, s.pause.def) * s.pause.unit, throttle + 5000);
  const release = Math.max(whole(server[s.release.key], s.release.min, s.release.max, s.release.def) * s.release.unit, pause + 30_000);
  return { throttleMs: throttle, pauseMs: pause, releaseMs: release };
}

/** Whether saved timings are in order, for the owner's save. The message says which step is wrong. */
export function focusTimingsProblem(server: Record<string, unknown>): string | undefined {
  const s = FOCUS_SETTINGS;
  const given = (k: keyof typeof s) => (server[s[k].key] === undefined ? s[k].def * s[k].unit : Number(server[s[k].key]) * s[k].unit);
  if (given("pause") <= given("throttle")) return "Pause hidden tabs later than you lower their quality.";
  if (given("release") <= given("pause")) return "Free the device later than you pause hidden tabs.";
}

/**
 * Where a tab is, given how long it has been out of front (undefined while it is in front). The Owner's hold is
 * never released: that session only ends when they end it, sign out or its own limits pass.
 */
export function focusStage(awayMs: number | undefined, t: FocusTimings, owner: boolean): FocusStage {
  if (awayMs === undefined || awayMs < t.throttleMs) return "active";
  if (awayMs < t.pauseMs) return "throttled";
  if (owner || awayMs < t.releaseMs) return "paused";
  return "released";
}

// ---------- the live quality line ----------

/**
 * What a running stream is asked to be: `kbps` the encoder's ceiling, `fps` a frame-rate cap (0 lifts it) and
 * `scale` the picture's size as a percent of the size the stream started at.
 */
export interface Tune {
  kbps: number;
  fps: number;
  scale: number;
}

/** A stream in the background: a few frames a second at half size, on a quarter of the bits. */
export const BACKGROUND = { fps: 5, scale: 50, bitrateShare: 0.25 };
export const TUNE_LIMITS = { minKbps: 500, maxKbps: 250_000, minFps: 5, maxFps: 240, minScale: 25, maxScale: 100 };

/** What the stream started with. A running stream is never asked for more. */
export interface TuneCeiling {
  kbps: number;
  /** Zero follows the host display. */
  fps: number;
}

export const tuneLine = (t: Tune) => `tune ${t.kbps} ${t.fps} ${t.scale}`;

/**
 * The line as the viewer sent it, held to the stream's ceiling: a bitrate or frame rate above what the stream started
 * with is lowered to it (the viewer estimates its ceiling and the owner's limits may be tighter), a size share above
 * 100 is refused. Undefined for anything malformed or out of range, and when the ceiling is not known.
 */
export function readTune(line: string, ceiling: TuneCeiling): Tune | undefined {
  const m = /^tune (\d{3,6}) (\d{1,3}) (\d{2,3})$/.exec(line);
  const L = TUNE_LIMITS;
  if (!m || ceiling.kbps < L.minKbps) return;
  const [kbps, fps, scale] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (kbps < L.minKbps || kbps > L.maxKbps || scale < L.minScale || scale > L.maxScale) return;
  if (fps !== 0 && (fps < L.minFps || fps > L.maxFps)) return;
  return { kbps: Math.min(kbps, ceiling.kbps), fps: ceiling.fps > 0 && fps > ceiling.fps ? ceiling.fps : fps, scale };
}

/** What the stream starts at: nothing lowered. */
export const fullTune = (ceiling: TuneCeiling): Tune => ({ kbps: ceiling.kbps, fps: 0, scale: 100 });

/** The viewer's own request with the background limits laid over it: the lower of each, never higher. */
export function backgroundTune(wanted: Tune, ceiling: TuneCeiling): Tune {
  const L = TUNE_LIMITS;
  const fps = wanted.fps === 0 ? BACKGROUND.fps : Math.min(wanted.fps, BACKGROUND.fps);
  return {
    kbps: Math.max(L.minKbps, Math.min(wanted.kbps, Math.round(ceiling.kbps * BACKGROUND.bitrateShare))),
    fps: Math.max(L.minFps, fps),
    scale: Math.min(wanted.scale, BACKGROUND.scale),
  };
}

export const sameTune = (a: Tune | undefined, b: Tune | undefined) =>
  a === b || (!!a && !!b && a.kbps === b.kbps && a.fps === b.fps && a.scale === b.scale);

// ---------- holding a session for the person who stepped away ----------

/** A device kept for one person after their live stream ended because their tab was away. */
export interface Hold {
  deviceId: string;
  /** The account that may take the session back, and nobody else. */
  person: string;
  /** The stream it was, so an administrator can name it to take over. */
  sessionId: string;
  /** When the hold ends. The Owner's is bounded only by the session's own limits. */
  until: number;
  /** For the activity log when it ends unclaimed: the dashboard owner's account id, the person's and device's names, and the address. */
  owner: string;
  user: string;
  device: string;
  ip: string;
}

/** Holds by device, with the rules that decide who may connect meanwhile. */
export class Holds {
  private byDevice = new Map<string, Hold>();

  /** Hold a device. Replaces any earlier hold on it. */
  hold(h: Hold) {
    this.byDevice.set(h.deviceId, h);
  }

  /** The live hold on a device, if any. An ended one is dropped on the way. */
  get(deviceId: string, now: number): Hold | undefined {
    const h = this.byDevice.get(deviceId);
    if (h && h.until <= now) {
      this.byDevice.delete(deviceId);
      return;
    }
    return h;
  }

  /**
   * Whether `person` may start a stream on the device now. The person it is held for may; everyone else may
   * not, unless an administrator names the held session to take it over.
   */
  allows(deviceId: string, person: string, now: number, takeover?: { administrator: boolean; replaceSession?: unknown }) {
    const h = this.get(deviceId, now);
    if (!h || h.person === person) return true;
    return !!takeover?.administrator && takeover.replaceSession === h.sessionId;
  }

  release(deviceId: string) {
    return this.byDevice.delete(deviceId);
  }

  /** Remove and return every hold that has ended, for the activity log. */
  expired(now: number): Hold[] {
    const out: Hold[] = [];
    for (const [id, h] of this.byDevice) if (h.until <= now) { out.push(h); this.byDevice.delete(id); }
    return out;
  }

  /** The session ids of every hold, ended or not until something asks after them. */
  sessionIds() {
    return [...this.byDevice.values()].map(h => h.sessionId);
  }

  get size() {
    return this.byDevice.size;
  }
}
