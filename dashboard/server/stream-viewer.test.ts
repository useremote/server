// The viewer's measurements and adaptation (src/lib/stream-telemetry.ts, src/lib/stream-adapt.ts), and how an
// adapted handshake reaches the host's settings line through viewerSettings and streamConfig.
import assert from "node:assert/strict";
import { test } from "node:test";
import { streamConfig } from "@remote/engine-client";
import { computeAutoBitrate } from "../../../engine/backend/headless/AutoBitrate.js";
import { Adapter, autoBitrateKbps, bitrateAt, classify, fpsRungs, heightRungs, timing } from "../src/lib/stream-adapt.ts";
import { StreamMeter, type TelemetrySample } from "../src/lib/stream-telemetry.ts";
import { defaultSessionSettings } from "../src/lib/types.ts";
import { checkedSettings, preferences, viewerSettings } from "./settings.ts";
import type { AuthData, Person } from "./store.ts";

const quiet: TelemetrySample = { receivedFps: 60, shownFps: 60, droppedFrames: 0, droppedFps: 0, dropPct: 0, droppedTotal: 0, receivedKbps: 8000,
  rttMs: 20, rttBaseMs: 20, queueDelayMs: 0, pingStalled: false, decodeMs: 3, renderMs: 1, decodeQueue: 0, jitterMs: 1 };
const congested = { ...quiet, receivedFps: 144, rttMs: 420, queueDelayMs: 400 };
const overloaded = { ...quiet, shownFps: 30, droppedFrames: 30, droppedFps: 30, dropPct: 50, decodeQueue: 9 };

test("the meter counts frames, drops, bitrate and decode time per window, and keeps totals", () => {
  const m = new StreamMeter(0);
  for (let i = 0; i < 60; i++) {
    m.arrived(12500, i * 16, 1);
    m.decoded(4);
    if (i % 10 === 0) m.drop();
    else m.rendered(1);
  }
  const s = m.sample(1000);
  assert.equal(s.receivedFps, 60);
  assert.equal(s.shownFps, 54);
  assert.equal(s.droppedFrames, 6);
  assert.equal(s.droppedFps, 6);
  assert.equal(s.dropPct, 10);
  assert.equal(s.receivedKbps, 6000);
  assert.equal(s.decodeMs, 4);
  assert.equal(s.renderMs, 1);
  assert.equal(s.decodeQueue, 1);
  assert.equal(s.jitterMs, 0);
  const next = m.sample(2000);
  assert.equal(next.receivedFps, 0);
  assert.equal(next.droppedTotal, 6);
  assert.equal(next.decodeMs, undefined, "no frames, no decode time");
});

test("round trips give a base and the queueing above it, and an unanswered ping counts while it waits", () => {
  const m = new StreamMeter(0);
  assert.equal(m.sample(1000).rttMs, undefined);
  assert.ok(m.ping(1000));
  assert.equal(m.ping(1010), false, "one ping at a time");
  m.pong(1030);
  m.ping(2000);
  m.pong(2130, 42);
  let s = m.sample(2200);
  assert.equal(s.hostRttMs, 42);
  assert.deepEqual([s.rttMs, s.rttBaseMs, s.queueDelayMs, s.pingStalled], [130, 30, 100, false]);
  m.ping(3000);
  s = m.sample(5500);
  assert.equal(s.pingStalled, true);
  assert.equal(s.rttMs, 2500);
  assert.equal(s.hostRttMs, undefined);
  assert.equal(s.queueDelayMs, 2470);
});

test("a still desktop is not jitter, but uneven motion is", () => {
  const m = new StreamMeter(0);
  for (const at of [0, 900, 1800]) m.arrived(100, at, 0);
  assert.equal(m.sample(2000).jitterMs, undefined);
  for (const at of [2000, 2016, 2050, 2066, 2100, 2116]) m.arrived(100, at, 0);
  assert.ok(m.sample(3000).jitterMs! > 5);
});

test("samples are classified by what is behind", () => {
  assert.equal(classify(quiet), "good");
  assert.equal(classify({ ...quiet, queueDelayMs: undefined }), undefined);
  assert.equal(classify(congested), "network");
  assert.equal(classify({ ...quiet, pingStalled: true }), "network");
  assert.equal(classify(overloaded), "decoder");
  // A few drops at a low rate are not overload.
  assert.equal(classify({ ...quiet, shownFps: 4, droppedFrames: 4, dropPct: 50 }), undefined);
});

test("a planned reconnect can reuse its previous dashboard RTT baseline", () => {
  const m = new StreamMeter(0, 30);
  m.ping(0);
  m.pong(220);
  assert.equal(m.sample(1000).queueDelayMs, 190);
});

test("ladders: whole Mbps with a floor, the engine's fixed heights, and lower frame rates", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(s => bitrateAt(20000, s)), [20000, 14000, 10000, 7000, 5000]);
  assert.equal(bitrateAt(4000, 4), 2000);
  assert.equal(bitrateAt(1500, 3), 1000, "never above a ceiling below the floor");
  assert.deepEqual(heightRungs(1440), [1080, 720]);
  assert.deepEqual(heightRungs(1600), [1440, 1080, 720]);
  assert.deepEqual(heightRungs(720), []);
  assert.deepEqual(fpsRungs(0), [60, 30]);
  assert.deepEqual(fpsRungs(60), [30]);
  assert.deepEqual(fpsRungs(30), []);
});

test("the automatic ceiling matches the engine's rule for every preset", () => {
  for (const [w, h] of [[1280, 720], [1920, 1080], [2560, 1440], [3840, 2160], [3440, 1440]])
    for (const preset of ["performance", "balanced", "quality", ""])
      assert.equal(autoBitrateKbps(w, h, preset), computeAutoBitrate(h, `${w}:${h}`, false, false, false, preset) * 1000, `${w}x${h} ${preset}`);
});

function drive(a: Adapter, samples: TelemetrySample[], from: number) {
  const decisions = [];
  let now = from;
  for (const s of samples) {
    now += 1000;
    const d = a.next(s, now);
    if (d) decisions.push({ at: now, ...d });
  }
  return { decisions, now };
}

test("network queueing lowers the bitrate first, then the resolution, then the frame rate, with a cooldown between", () => {
  const a = new Adapter({ ceilingKbps: 20000, baseHeight: 1080, baseFps: 0 });
  a.connected(0);
  // The grace period after connecting ignores the keyframe burst.
  assert.equal(drive(a, Array(4).fill(congested), 0).decisions.length, 0);
  const { decisions } = drive(a, Array(60).fill(congested), 5000);
  const knobs = decisions.map(d => d.knob);
  assert.deepEqual(knobs.slice(0, 4), ["bitrate", "bitrate", "bitrate", "bitrate"]);
  assert.deepEqual(knobs.slice(4), ["resolution", "fps", "fps"]);
  for (let i = 1; i < decisions.length; i++) assert.ok(decisions[i].at - decisions[i - 1].at >= timing.cooldownMs);
  assert.deepEqual(a.overrides(), { stream_bitrate_auto: false, stream_bitrate: 5000, stream_resolution: "fixed", stream_aspect: "auto", stream_height: 720, stream_fps: 30 });
  assert.equal(a.describe(), "5 Mbps, 720p, 30 fps");
});

test("a struggling decoder lowers the resolution before the bitrate", () => {
  const a = new Adapter({ ceilingKbps: 20000, baseHeight: 1440, baseFps: 60 });
  a.connected(0);
  const { decisions } = drive(a, Array(30).fill(overloaded), 5000);
  assert.deepEqual(decisions.map(d => d.knob).slice(0, 3), ["resolution", "resolution", "fps"]);
  assert.equal(a.pressure, "decoder");
});

test("a stream following a 30 fps display never requests a higher frame rate", () => {
  const a = new Adapter({ ceilingKbps: 2000, baseHeight: 720, baseFps: 0 });
  a.connected(0);
  assert.deepEqual(drive(a, Array(30).fill({ ...congested, receivedFps: 30 }), 5000).decisions, []);
  assert.equal(a.overrides().stream_fps, undefined);
});

test("a few bad seconds among good ones change nothing", () => {
  const a = new Adapter({ ceilingKbps: 20000, baseHeight: 1080, baseFps: 0 });
  a.connected(0);
  const mixed = Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? congested : quiet));
  assert.equal(drive(a, mixed, 5000).decisions.length, 0);
});

test("stepping up waits for a quiet spell, undoes the last step first, and waits longer after a failed attempt", () => {
  const a = new Adapter({ ceilingKbps: 20000, baseHeight: 1080, baseFps: 0 });
  a.connected(0);
  let { now } = drive(a, Array(14).fill(congested), 5000);
  assert.equal(a.level.bitrate, 2);
  // The hold counts from the first quiet second.
  let run = drive(a, Array(timing.holdMs / 1000).fill(quiet), now);
  assert.equal(run.decisions.length, 0, "not before the hold");
  run = drive(a, [quiet], run.now);
  assert.equal(run.decisions[0]?.direction, "up");
  assert.equal(a.level.bitrate, 1);
  // Congestion returns right away: the attempt failed and the next one waits twice as long.
  run = drive(a, Array(timing.cooldownMs / 1000).fill(congested), run.now);
  assert.equal(run.decisions[0]?.direction, "down");
  assert.equal(a.hold, timing.holdMs * 2);
  run = drive(a, Array(timing.holdMs / 1000 + 5).fill(quiet), run.now);
  assert.equal(run.decisions.length, 0);
  run = drive(a, Array(timing.holdMs / 1000).fill(quiet), run.now);
  assert.equal(run.decisions[0]?.direction, "up");
  now = run.now;
  // Back to full quality after the remaining step, then nothing more to do.
  run = drive(a, Array(600).fill(quiet), now);
  assert.equal(a.adapted, false);
  assert.deepEqual(a.overrides(), {});
  assert.equal(a.describe(), undefined);
  assert.ok(a.hold <= timing.holdMs * 2);
});

test("an adapted handshake reaches the host's settings line, within the owner's limits", () => {
  const device = { video_codec: "h264", displayId: -1 };
  const base = { ...defaultSessionSettings, screenWidth: 1920, screenHeight: 1080, access: "full" };
  const line = (viewer: Record<string, unknown>, server: Record<string, unknown> = {}) =>
    streamConfig(server, device, viewerSettings(viewer), "full").config.split(" ");
  const [w, h, fps, kbps] = line({ ...base, stream_bitrate_auto: false, stream_bitrate: 7000, stream_resolution: "fixed", stream_aspect: "auto", stream_height: 720, stream_fps: 30 });
  assert.deepEqual([w, h, fps, kbps].map(Number), [1280, 720, 30, 7000]);
  // The owner's maximum still wins over a manual ceiling.
  assert.equal(Number(line({ ...base, stream_bitrate_auto: false, stream_bitrate: 50000 }, { max_allowed_bitrate: 10 })[3]), 10000);
  // Viewer-only keys are accepted and change nothing the host reads.
  assert.deepEqual(line({ ...base, stream_scale: "native", playback_volume: 40, playback_muted: true, stream_adaptive: false }), line(base));
  assert.equal(viewerSettings({ ...base, playback_volume: 400 }).playback_volume, undefined, "out of range is dropped");
});

test("the server keeps limits, not stream defaults: those of an older version are dropped", () => {
  const defaults = { stream_preset: "performance", stream_resolution: "fixed", stream_fps: 144, video_codec: "hevc", fullscreen_on_start: true };
  assert.deepEqual(checkedSettings("global", { ...defaults, max_allowed_frame_rate: 60, native_host_enabled: true }), { max_allowed_frame_rate: 60, native_host_enabled: true });
  assert.throws(() => checkedSettings("global", { max_allowed_frame_rate: -1 }));
  const d = { owner: { id: "o", userId: "o" }, server: defaults, devices: [], grants: [], members: [], ownerPreferences: { connect_access: "full" } } as unknown as AuthData;
  const mine = preferences(d, { id: "o" } as Person);
  assert.deepEqual([mine.stream_preset, mine.stream_fps, mine.fullscreen_on_start, "connect_access" in mine], ["balanced", 0, false, false]);
  assert.equal(viewerSettings(defaults).stream_preset, "performance");
});
