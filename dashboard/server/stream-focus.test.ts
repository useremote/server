// The pure rules behind background throttling, the live quality line, holding a session for the person who stepped
// away, and the plain-words statistics. No server and no browser: every rule takes its inputs as arguments.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backgroundTune, BACKGROUND, focusStage, focusTimings, focusTimingsProblem, FOCUS_DEFAULTS, fullTune, Holds, readTune, sameTune, tuneLine,
} from "../src/lib/stream-focus.ts";
import { Adapter, bitrateAt, timing } from "../src/lib/stream-adapt.ts";
import { policyFor } from "../src/lib/stream-policy.ts";
import type { TelemetrySample } from "../src/lib/stream-telemetry.ts";

const S = 1000, MIN = 60_000;

test("focus timings default to 15 seconds, a minute and five minutes, and stay inside their limits and in order", () => {
  assert.deepEqual(focusTimings({}), { throttleMs: 15 * S, pauseMs: 60 * S, releaseMs: 5 * MIN });
  assert.deepEqual(focusTimings({}), FOCUS_DEFAULTS);
  assert.deepEqual(focusTimings({ focus_throttle_after_seconds: 30, focus_pause_after_seconds: 120, focus_release_after_minutes: 10 }),
    { throttleMs: 30 * S, pauseMs: 120 * S, releaseMs: 10 * MIN });
  // Out of range, fractional or the wrong type: that step falls back to its default.
  assert.equal(focusTimings({ focus_throttle_after_seconds: 1 }).throttleMs, 15 * S);
  assert.equal(focusTimings({ focus_throttle_after_seconds: 301 }).throttleMs, 15 * S);
  assert.equal(focusTimings({ focus_throttle_after_seconds: 7.5 }).throttleMs, 15 * S);
  assert.equal(focusTimings({ focus_pause_after_seconds: "60" }).pauseMs, 60 * S);
  assert.equal(focusTimings({ focus_release_after_minutes: 0 }).releaseMs, 5 * MIN);
  assert.equal(focusTimings({ focus_release_after_minutes: 121 }).releaseMs, 5 * MIN);
  // Out of order: each step is lifted past the one before, so the stages never run backwards.
  const lifted = focusTimings({ focus_throttle_after_seconds: 200, focus_pause_after_seconds: 30, focus_release_after_minutes: 1 });
  assert.ok(lifted.throttleMs < lifted.pauseMs && lifted.pauseMs < lifted.releaseMs, JSON.stringify(lifted));
});

test("saving timings out of order is refused with the step that is wrong", () => {
  assert.equal(focusTimingsProblem({}), undefined);
  assert.equal(focusTimingsProblem({ focus_throttle_after_seconds: 20, focus_pause_after_seconds: 30, focus_release_after_minutes: 2 }), undefined);
  assert.match(focusTimingsProblem({ focus_throttle_after_seconds: 60, focus_pause_after_seconds: 60 })!, /Pause hidden tabs later/);
  assert.match(focusTimingsProblem({ focus_pause_after_seconds: 300, focus_release_after_minutes: 5 })!, /Free the device later/);
  // A missing key counts as its default.
  assert.match(focusTimingsProblem({ focus_throttle_after_seconds: 120 })!, /Pause hidden tabs later/);
});

test("a tab goes active, throttled, paused and released by how long it was away, and the owner is never released", () => {
  const t = focusTimings({});
  assert.equal(focusStage(undefined, t, false), "active", "in front");
  assert.equal(focusStage(0, t, false), "active");
  assert.equal(focusStage(14_999, t, false), "active");
  assert.equal(focusStage(15 * S, t, false), "throttled");
  assert.equal(focusStage(59_999, t, false), "throttled");
  assert.equal(focusStage(60 * S, t, false), "paused");
  assert.equal(focusStage(5 * MIN - 1, t, false), "paused");
  assert.equal(focusStage(5 * MIN, t, false), "released");
  assert.equal(focusStage(24 * 60 * MIN, t, false), "released");
  // The owner's session is paused and held, never let go.
  assert.equal(focusStage(5 * MIN, t, true), "paused");
  assert.equal(focusStage(24 * 60 * MIN, t, true), "paused");
  assert.equal(focusStage(10 * S, t, true), "active");
});

test("the live quality line is strict, and a request above the stream's own limits is lowered to them", () => {
  const ceiling = { kbps: 20_000, fps: 60 };
  assert.equal(tuneLine({ kbps: 6000, fps: 30, scale: 50 }), "tune 6000 30 50");
  assert.deepEqual(readTune("tune 6000 30 50", ceiling), { kbps: 6000, fps: 30, scale: 50 });
  assert.deepEqual(readTune("tune 20000 0 100", ceiling), { kbps: 20_000, fps: 0, scale: 100 });
  // Above the ceiling it is lowered: the viewer estimates it and the owner's limits may be tighter.
  assert.deepEqual(readTune("tune 90000 144 100", ceiling), { kbps: 20_000, fps: 60, scale: 100 });
  assert.deepEqual(readTune("tune 90000 144 100", { kbps: 20_000, fps: 0 }), { kbps: 20_000, fps: 144, scale: 100 }, "a stream that follows the display may be capped at any rate");
  for (const bad of ["tune", "tune 6000 30", "tune 6000 30 50 1", "tune 499 30 50", "tune 250001 30 50", "tune 6000 4 50", "tune 6000 241 50",
    "tune 6000 30 24", "tune 6000 30 101", "tune -6000 30 50", "tune 6000 30 50\n", "tune 6000  30 50", "tune 6000 3.5 50", "TUNE 6000 30 50", "tune 6000 30 0x32", " tune 6000 30 50"])
    assert.equal(readTune(bad, ceiling), undefined, JSON.stringify(bad));
  assert.equal(readTune("tune 6000 30 50", { kbps: 0, fps: 0 }), undefined, "a stream whose limits are unknown takes no quality line");
});

test("a tab in the background gets 5 fps at half size on a quarter of the bits, and never more than the viewer already asked for", () => {
  const ceiling = { kbps: 20_000, fps: 60 };
  assert.deepEqual(backgroundTune(fullTune(ceiling), ceiling), { kbps: 5000, fps: BACKGROUND.fps, scale: BACKGROUND.scale });
  assert.deepEqual(BACKGROUND, { fps: 5, scale: 50, bitrateShare: 0.25 });
  // The viewer had already lowered it further: the background never raises it again.
  assert.deepEqual(backgroundTune({ kbps: 2000, fps: 5, scale: 33 }, ceiling), { kbps: 2000, fps: 5, scale: 33 });
  assert.deepEqual(backgroundTune({ kbps: 8000, fps: 30, scale: 75 }, ceiling), { kbps: 5000, fps: 5, scale: 50 });
  // A small stream keeps the engine's lowest bitrate.
  assert.equal(backgroundTune(fullTune({ kbps: 1000, fps: 0 }), { kbps: 1000, fps: 0 }).kbps, 500);
  assert.ok(sameTune({ kbps: 1, fps: 2, scale: 3 }, { kbps: 1, fps: 2, scale: 3 }));
  assert.ok(!sameTune({ kbps: 1, fps: 2, scale: 3 }, { kbps: 1, fps: 2, scale: 4 }));
  assert.ok(!sameTune(undefined, { kbps: 1, fps: 2, scale: 3 }));
});

test("a held session is the person's alone until it ends, and only an administrator naming it may take it over", () => {
  const holds = new Holds();
  const hold = (until: number) => ({ deviceId: "pc", person: "alice", sessionId: "s1", until, owner: "o", user: "Alice", device: "PC", ip: "1.2.3.4" });
  assert.equal(holds.allows("pc", "bob", 1000), true, "nothing held");
  holds.hold(hold(5000));
  assert.equal(holds.allows("pc", "alice", 1000), true, "the person it is held for");
  assert.equal(holds.allows("pc", "bob", 1000), false, "nobody else");
  assert.equal(holds.allows("pc", "bob", 1000, { administrator: false, replaceSession: "s1" }), false, "naming it is not enough");
  assert.equal(holds.allows("pc", "bob", 1000, { administrator: true }), false, "an administrator must name the session");
  assert.equal(holds.allows("pc", "bob", 1000, { administrator: true, replaceSession: "other" }), false);
  assert.equal(holds.allows("pc", "bob", 1000, { administrator: true, replaceSession: "s1" }), true);
  assert.equal(holds.allows("other-device", "bob", 1000), true, "other devices are free");
  // At its end the device is free, and the ended hold is reported once.
  assert.equal(holds.allows("pc", "bob", 4999), false);
  assert.equal(holds.allows("pc", "bob", 5000), true);
  assert.equal(holds.size, 0);
  holds.hold(hold(8000));
  assert.deepEqual(holds.expired(7999), []);
  assert.deepEqual(holds.expired(8000).map(h => h.sessionId), ["s1"]);
  assert.deepEqual(holds.expired(9000), []);
  // Released by hand, as when the person comes back or ends it.
  holds.hold(hold(8000));
  assert.equal(holds.release("pc"), true);
  assert.equal(holds.release("pc"), false);
  assert.equal(holds.allows("pc", "bob", 1), true);
  // The owner's hold has no end of its own.
  holds.hold(hold(Infinity));
  assert.equal(holds.allows("pc", "bob", 1e15), false);
});

const sample = (over: Partial<TelemetrySample> = {}): TelemetrySample => ({
  receivedFps: 60, shownFps: 60, droppedFrames: 0, droppedFps: 0, dropPct: 0, droppedTotal: 0, receivedKbps: 8000,
  rttMs: 20, rttBaseMs: 18, queueDelayMs: 2, pingStalled: false, decodeMs: 4, renderMs: 2, decodeQueue: 0, ...over,
});

test("adaptation lowers bitrate first for the network, then size, then frame rate, and raises them back in reverse", () => {
  Object.assign(timing, { graceMs: 0, window: 2, cooldownMs: 0, holdMs: 10, maxHoldMs: 100 });
  const quick = { ...policyFor({}), downAfter: 2 };
  const adapter = new Adapter({ ceilingKbps: 20_000, baseHeight: 1080, baseFps: 60 }, quick);
  adapter.connected(0);
  let now = 0;
  const feed = (s: TelemetrySample, times = 2) => {
    let last;
    for (let i = 0; i < times; i++) last = adapter.next(s, (now += 1000));
    return last;
  };
  assert.deepEqual(adapter.tune(), { kbps: 20_000, fps: 0, scale: 100 }, "full quality at the start");
  const congested = sample({ queueDelayMs: 400 });
  assert.equal(feed(congested)?.knob, "bitrate");
  assert.deepEqual(adapter.tune(), { kbps: bitrateAt(20_000, 1), fps: 0, scale: 100 });
  assert.equal(feed(congested)?.knob, "bitrate");
  assert.equal(feed(congested)?.knob, "bitrate");
  assert.equal(feed(congested)?.knob, "bitrate");
  // Bitrate is at its lowest step: the picture gets smaller next, then the frame rate drops.
  assert.equal(feed(congested)?.knob, "resolution");
  assert.deepEqual(adapter.tune(), { kbps: bitrateAt(20_000, 4), fps: 0, scale: Math.round(100 * 720 / 1080) });
  assert.equal(feed(congested)?.knob, "fps");
  assert.deepEqual(adapter.tune(), { kbps: bitrateAt(20_000, 4), fps: 30, scale: Math.round(100 * 720 / 1080) });
  assert.equal(feed(congested), undefined, "nothing left to give");
  assert.equal(adapter.describe(), "5 Mbps, 720p, 30 fps");
  // A quiet stretch brings them back one at a time, the last lowered first.
  const calm = sample({ queueDelayMs: 5 });
  const ups: string[] = [];
  for (let i = 0; i < 400 && adapter.adapted; i++) {
    const d = adapter.next(calm, (now += 1000));
    if (d) ups.push(d.knob);
  }
  assert.deepEqual(ups, ["fps", "resolution", "bitrate", "bitrate", "bitrate", "bitrate"]);
  assert.deepEqual(adapter.tune(), { kbps: 20_000, fps: 0, scale: 100 });
  // A decoder that cannot keep up drops pixels and frames before bits.
  const slow = new Adapter({ ceilingKbps: 20_000, baseHeight: 1440, baseFps: 60 }, quick);
  slow.connected(0);
  now = 0;
  const behind = sample({ decodeQueue: 8 });
  let first;
  for (let i = 0; i < 2; i++) first = slow.next(behind, (now += 1000));
  assert.equal(first?.knob, "resolution");
  assert.equal(slow.tune().scale, Math.round(100 * 1080 / 1440));
  // Turning adaptation off puts the stream back at full quality at once.
  slow.reset();
  assert.deepEqual(slow.tune(), fullTune({ kbps: 20_000, fps: 0 }));
  assert.equal(slow.adapted, false);
});
