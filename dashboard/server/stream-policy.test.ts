// Stream presets as priorities (src/lib/stream-policy.ts): what each preset makes adaptation do, how older saved
// settings come forward, Automatic versus Manual, and the fallbacks and measurements that keep a stream usable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseCodec, presetMaxHeight, streamConfig, type EncoderReport } from "@remote/engine-client";
import { Adapter, classify, liveTiming, timing } from "../src/lib/stream-adapt.ts";
import { automatic, isManual, migrateStreamSettings, overrideNote, policyFor, presetOf } from "../src/lib/stream-policy.ts";
import { BASE_WINDOW_MS, StreamMeter, type TelemetrySample } from "../src/lib/stream-telemetry.ts";
import { changeSetting } from "../src/lib/settings.ts";
import { defaultSessionSettings, normalizeSettings } from "../src/lib/types.ts";
import { viewerSettings } from "./settings.ts";

const quiet: TelemetrySample = { receivedFps: 144, shownFps: 144, droppedFrames: 0, droppedFps: 0, dropPct: 0, droppedTotal: 0, receivedKbps: 8000,
  rttMs: 20, rttBaseMs: 20, queueDelayMs: 0, pingStalled: false, decodeMs: 3, renderMs: 1, decodeQueue: 0, jitterMs: 1 };
const congested = { ...quiet, rttMs: 420, queueDelayMs: 400 };
const overloaded = { ...quiet, shownFps: 30, droppedFrames: 30, droppedFps: 30, dropPct: 50, decodeQueue: 9 };

function knobs(a: Adapter, s: TelemetrySample, seconds: number) {
  a.connected(0);
  const out: string[] = [];
  for (let now = timing.graceMs; now < timing.graceMs + seconds * 1000; now += 1000) {
    const d = a.next(s, now);
    if (d) out.push(d.knob);
  }
  return out;
}

test("each preset orders what adaptation gives up, and how far it goes", () => {
  const limits = { ceilingKbps: 20000, baseHeight: 2160, baseFps: 0 };
  // Balanced is the behavior of before presets.
  assert.deepEqual(knobs(new Adapter(limits, policyFor({ stream_preset: "balanced" })), congested, 120),
    ["bitrate", "bitrate", "bitrate", "bitrate", "resolution", "resolution", "resolution", "fps", "fps"]);
  // Performance keeps 60 fps or more, whatever happens.
  const perf = new Adapter(limits, policyFor({ stream_preset: "performance" }));
  assert.deepEqual(knobs(perf, congested, 120), ["bitrate", "bitrate", "bitrate", "bitrate", "resolution", "resolution", "resolution", "fps"]);
  assert.equal(perf.overrides().stream_fps, 60);
  // Quality gives up frame rate before resolution, and keeps at least 1080 lines.
  const quality = new Adapter(limits, policyFor({ stream_preset: "quality" }));
  assert.deepEqual(knobs(quality, congested, 120), ["bitrate", "bitrate", "bitrate", "bitrate", "fps", "fps", "resolution", "resolution"]);
  assert.equal(quality.overrides().stream_height, 1080);
  // A struggling decoder: Quality drops frames first, Performance pixels.
  assert.equal(knobs(new Adapter(limits, policyFor({ stream_preset: "quality" })), overloaded, 20)[0], "fps");
  assert.equal(knobs(new Adapter(limits, policyFor({ stream_preset: "performance" })), overloaded, 20)[0], "resolution");
});

test("the delay budget follows the preset, and Lowest latency reacts to the first sign of queueing", () => {
  const delayed = { ...quiet, queueDelayMs: 120 };
  assert.equal(classify(delayed, policyFor({ stream_preset: "performance" })), "network");
  assert.equal(classify(delayed, policyFor({ stream_preset: "balanced" })), undefined);
  assert.equal(classify({ ...quiet, queueDelayMs: 200 }, policyFor({ stream_preset: "quality" })), undefined);
  assert.equal(classify({ ...quiet, queueDelayMs: 70 }, policyFor({ stream_preset: "quality", stream_latency: "lowest" })), "network");
  // Lowest also steps down after three bad seconds instead of four.
  assert.equal(policyFor({ stream_latency: "lowest" }).downAfter, 3);
  // Without a policy, the rule of before presets.
  assert.equal(classify({ ...quiet, queueDelayMs: 140 }), undefined);
  assert.equal(classify({ ...quiet, queueDelayMs: 160 }), "network");
});

test("a host that tunes the running stream is adapted sooner, and goes back up sooner", () => {
  const steps = (live: boolean) => {
    const a = new Adapter({ ceilingKbps: 20000, baseHeight: 1080, baseFps: 0 });
    a.live = live;
    a.connected(0);
    const at: number[] = [];
    for (let now = timing.graceMs; now < timing.graceMs + 30_000; now += 1000) if (a.next(congested, now)) at.push(now);
    return at;
  };
  const slow = steps(false), fast = steps(true);
  assert.ok(fast.length > slow.length, `${fast.length} live steps, ${slow.length} reconnecting`);
  for (let i = 1; i < fast.length; i++) assert.ok(fast[i] - fast[i - 1] >= liveTiming.cooldownMs);
  const a = new Adapter({ ceilingKbps: 20000, baseHeight: 1080, baseFps: 0 });
  a.live = true;
  assert.equal(a.hold, liveTiming.holdMs);
});

test("Automatic resolution under Performance stays at 1080 lines, a chosen size is never capped", () => {
  assert.equal(presetMaxHeight("performance"), 1080);
  assert.equal(presetMaxHeight("balanced"), 0);
  const size = (viewer: Record<string, unknown>) => streamConfig({}, { video_codec: "h264" },
    viewerSettings({ ...defaultSessionSettings, screenWidth: 2560, screenHeight: 1440, ...viewer }), "user").config.split(" ").slice(0, 2).map(Number);
  assert.deepEqual(size({ stream_preset: "performance" }), [1920, 1080]);
  assert.deepEqual(size({ stream_preset: "balanced" }), [2560, 1440]);
  assert.deepEqual(size({ stream_preset: "quality" }), [2560, 1440]);
  assert.deepEqual(size({ stream_preset: "performance", stream_resolution: "2560x1440" }), [2560, 1440]);
  // A screen under the ceiling is streamed as it is.
  assert.deepEqual(streamConfig({}, { video_codec: "h264" }, viewerSettings({ ...defaultSessionSettings, stream_preset: "performance", screenWidth: 1600, screenHeight: 900 }), "user")
    .config.split(" ").slice(0, 2).map(Number), [1600, 900]);
});

test("Automatic moves on from a codec that failed in this browser, Performance asks H.264 first", () => {
  const host: EncoderReport = { codecs: ["av1", "hevc", "h264"], hardware: true, yuv444: [], hdr: false };
  const all = { av1: "hardware", hevc: "hardware", h264: "hardware" } as const;
  assert.equal(chooseCodec("auto", host, all), "hevc");
  // stream.ts leaves a failed codec out of the report for 30 days.
  assert.equal(chooseCodec("auto", host, { av1: "hardware", h264: "hardware" }), "av1");
  assert.equal(chooseCodec("auto", host, { h264: "hardware" }), "h264");
  assert.equal(chooseCodec("auto", host, all, { performance: true }), "h264");
  const codec = (preset: string) => streamConfig({}, { video_codec: "auto" }, viewerSettings({ ...defaultSessionSettings, stream_preset: preset }), "user", { host, viewer: all }).codec;
  assert.equal(codec("performance"), "h264");
  assert.equal(codec("balanced"), "hevc");
  assert.equal(codec("custom"), "hevc", "old Custom streams as Balanced");
});

test("settings saved before presets were priorities come forward with their values", () => {
  // Custom becomes the preset its bitrate followed, and keeps what it had: those values are Manual now.
  const custom = migrateStreamSettings({ stream_preset: "custom", stream_bitrate_preset: "quality", stream_fps: 120, stream_resolution: "2560x1440" });
  assert.deepEqual(custom, { stream_preset: "quality", stream_bitrate_preset: "quality", stream_fps: 120, stream_resolution: "2560x1440" });
  assert.equal(migrateStreamSettings({ stream_preset: "custom" }).stream_preset, "balanced");
  // The engine's resolution rules are Automatic, and Performance's keeps its intent.
  assert.deepEqual(migrateStreamSettings({ stream_resolution: "auto-perf" }), { stream_resolution: "device", stream_preset: "performance" });
  assert.deepEqual(migrateStreamSettings({ stream_resolution: "auto-balanced", stream_preset: "balanced" }), { stream_resolution: "device", stream_preset: "balanced" });
  const current = { stream_preset: "performance", stream_resolution: "device" };
  assert.equal(migrateStreamSettings(current), current, "nothing to do returns the same object");
  // Every reader goes through normalizeSettings.
  const read = normalizeSettings(defaultSessionSettings, { stream_preset: "custom", stream_resolution: "auto", stream_fps: 90 });
  assert.equal(read.stream_preset, "balanced");
  assert.equal(read.stream_resolution, "device");
  assert.equal(read.stream_fps, 90);
  assert.equal(read.stream_latency, "auto");
  assert.equal(presetOf({ stream_preset: "custom" }), "balanced");
});

test("each override is Automatic or Manual, says what Automatic picked, and resets on its own", () => {
  const s = { ...defaultSessionSettings };
  for (const key of ["stream_resolution", "stream_fps", "stream_bitrate", "stream_latency"]) assert.equal(isManual(key, s), false, key);
  assert.equal(overrideNote("stream_resolution", s), "Automatic, matches this screen");
  assert.equal(overrideNote("stream_resolution", { ...s, stream_preset: "performance" }), "Automatic, this screen up to 1080p");
  assert.equal(overrideNote("stream_resolution", s, { resolution: "2560 x 1440" }), "Automatic, streaming 2560 × 1440");
  assert.equal(overrideNote("stream_fps", s, { fps: 59.6 }), "Automatic, up to 60 fps");
  assert.equal(overrideNote("stream_bitrate", s, { ceilingKbps: 18000 }), "Automatic, up to 18 Mbps");
  assert.equal(overrideNote("stream_bitrate", s, { ceilingKbps: 18000, adaptedKbps: 9000 }), "Automatic, 9 Mbps for this connection");
  assert.equal(overrideNote("stream_latency", s), "Automatic, steps down after 150 ms of added delay");
  const manual = { ...s, stream_resolution: "3840x2160", stream_fps: 120, stream_bitrate_auto: false, stream_latency: "lowest" };
  for (const key of ["stream_resolution", "stream_fps", "stream_bitrate", "stream_latency"]) assert.equal(isManual(key, manual), true, key);
  assert.equal(overrideNote("stream_fps", manual), "Manual");
  // Reset to automatic puts every override back and leaves the preset.
  const reset = { ...manual, stream_preset: "quality", ...automatic() };
  for (const key of ["stream_resolution", "stream_fps", "stream_bitrate", "stream_latency"]) assert.equal(isManual(key, reset), false, key);
  assert.equal(reset.stream_preset, "quality");
});

test("choosing a preset keeps manual values, and a manual value keeps the preset", () => {
  const s = { ...defaultSessionSettings, stream_fps: 120 };
  const quality = changeSetting(s, "stream_preset", "quality");
  assert.equal(quality.stream_fps, 120);
  assert.equal(quality.stream_bitrate_preset, "quality", "the engine's bitrate share follows");
  assert.equal(changeSetting(quality, "stream_resolution", "1920x1080").stream_preset, "quality");
});

test("the server accepts the preset and latency from viewers, and old Custom still", () => {
  assert.equal(viewerSettings({ stream_preset: "quality", stream_latency: "lowest" }).stream_latency, "lowest");
  assert.equal(viewerSettings({ stream_preset: "custom" }).stream_preset, "balanced", "read as the preset it stands for");
  assert.equal(viewerSettings({ stream_latency: "instant" }).stream_latency, undefined, "an unknown value is dropped");
});

test("the path's own round trip is the lowest of the last few minutes, so a slower network stops reading as queueing", () => {
  const m = new StreamMeter(0);
  const pong = (at: number, rtt: number) => { m.ping(at - rtt); m.pong(at, undefined); };
  pong(1000, 20);
  assert.equal(m.sample(1000).queueDelayMs, 0);
  // Another network: every round trip is 80 ms from now on.
  let t = 2000;
  for (; t < BASE_WINDOW_MS; t += 1000) pong(t, 80);
  assert.equal(m.sample(t).queueDelayMs, 60, "within the window it reads as added delay");
  for (; t < 2 * BASE_WINDOW_MS + 2000; t += 1000) pong(t, 80);
  assert.equal(m.sample(t).queueDelayMs, 0, "after it, the new path is the base");
  assert.equal(m.sample(t).rttBaseMs, 80);
  // Queueing on the new path still shows.
  pong(t + 1000, 300);
  assert.equal(m.sample(t + 1000).queueDelayMs, 220);
});
