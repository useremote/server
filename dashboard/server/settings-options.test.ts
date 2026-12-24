// Settings that offer a named choice (Never, Unlimited, Automatic, Primary display) store the value they always
// stored, and the server still checks the range of every typed number.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkedSettings } from "./settings.ts";

const ok = (raw: Record<string, unknown>, scope: "global" | "device" = "global") => assert.deepEqual(checkedSettings(scope, raw), raw);
const bad = (raw: Record<string, unknown>, scope: "global" | "device" = "global") => assert.throws(() => checkedSettings(scope, raw));

test("Never for idle sessions is 0 minutes, and a typed timeout stays from 1 minute to 24 hours", () => {
  ok({ session_idle_timeout_minutes: 0 });
  ok({ session_idle_timeout_minutes: 1 });
  ok({ session_idle_timeout_minutes: 1440 });
  bad({ session_idle_timeout_minutes: 1441 });
  bad({ session_idle_timeout_minutes: -1 });
  bad({ session_idle_timeout_minutes: 2.5 });
});

test("hidden tab timings have no Never and keep their limits in their stored unit", () => {
  ok({ focus_throttle_after_seconds: 120, focus_pause_after_seconds: 600, focus_release_after_minutes: 60 });
  bad({ focus_throttle_after_seconds: 0 });
  bad({ focus_release_after_minutes: 121 });
  assert.throws(() => checkedSettings("global", { focus_throttle_after_seconds: 120, focus_pause_after_seconds: 60 }), /Pause hidden tabs later/);
});

test("Unlimited frame rate and bitrate are 0, presets and custom values are whole numbers in range", () => {
  ok({ max_allowed_frame_rate: 0, max_allowed_bitrate: 0 });
  ok({ max_allowed_frame_rate: 45, max_allowed_bitrate: 250 });
  bad({ max_allowed_frame_rate: 241 });
  bad({ max_allowed_bitrate: 251 });
  bad({ max_allowed_bitrate: 12.5 });
});

test("Unlimited resolution is 0x0, and either side may stay open", () => {
  ok({ max_allowed_stream_resolution: "0x0" });
  ok({ max_allowed_stream_resolution: "2560x1440" });
  ok({ max_allowed_stream_resolution: "2560x0" });
  bad({ max_allowed_stream_resolution: "100x100" });
  bad({ max_allowed_stream_resolution: "wide" });
});

test("the primary display is -1 and the device keeps any display number", () => {
  ok({ displayId: -1 }, "device");
  ok({ displayId: 3 }, "device");
  bad({ displayId: -2 }, "device");
});
