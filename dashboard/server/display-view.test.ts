// What a viewer does with a computer's displays: grouping, the size and orientation of a stream.
// All pure. Nothing here touches a real display.
import assert from "node:assert/strict";
import { test } from "node:test";
import { viewDisplays, type Screen } from "@remote/shared/displays";
import { streamConfig } from "@remote/engine-client";
import { groupDisplays, toViewDisplays } from "../src/lib/monitor-displays.ts";
import { orientationOf, orientationReasons, parseSize, sizeFor, sizeReason, sizedScreen, turnedScreen } from "../src/lib/display-modes.ts";

const screen = (id: number, stream: number, virtualized: boolean, over: Partial<Screen> = {}): Screen =>
  ({ id, stream, virtualized, x: 0, y: 0, width: 1920, height: 1080, hz: 60, rotation: 0, ...over });
const monitors = [{ id: 0, name: "Display 1", primary: true }, { id: 1, name: "Display 2" }, { id: 2, name: "VDD" }];
const displays = toViewDisplays(viewDisplays(monitors, [
  screen(1, 0, false), screen(2, 1, false, { x: 1920 }), screen(3, 2, true, { x: 3840, width: 1080, height: 1920, rotation: 1 }),
]));

test("physical monitors and virtual displays are two groups, in the host's order", () => {
  const { physical, virtual } = groupDisplays(displays);
  assert.deepEqual(physical.map(d => d.id), ["0", "1"]);
  assert.deepEqual(virtual.map(d => d.id), ["2"]);
  assert.equal(virtual[0].label, "Virtual display 3");
  assert.equal(physical[0].primary, true);
});

test("a host that reports no geometry still gives the viewer display sizes", () => {
  const plain = toViewDisplays(viewDisplays(monitors, undefined));
  assert.deepEqual(plain.map(d => [d.x, d.width, d.height, d.virtual]), [[0, 1920, 1080, false], [1920, 1920, 1080, false], [3840, 1920, 1080, false]]);
  // The dashboard of an older version sends only an id and a name.
  assert.deepEqual(toViewDisplays([{ id: "0", label: "A" }, { id: "1", label: "B" }]).map(d => d.x), [0, 1920]);
});

test("orientation starts as the display's own, so a 1080 x 1920 monitor is portrait", () => {
  assert.equal(orientationOf({ width: 1920, height: 1080, rotation: 0 }), 0);
  assert.equal(orientationOf({ width: 1080, height: 1920, rotation: 0 }), 1);
  assert.equal(orientationOf({ width: 1080, height: 1920, rotation: 1 }), 1);
  assert.equal(orientationOf({ width: 1920, height: 1080, rotation: 2 }), 0);
  assert.equal(orientationOf({ width: 1080, height: 1920, rotation: 3 }), 1);
});

test("turning a virtual display turns its mode with it and never sends the viewer's own fields", () => {
  const landscape = screen(3, 2, true);
  assert.deepEqual(turnedScreen(landscape, 1), { id: 3, virtualized: true, x: 0, y: 0, width: 1080, height: 1920, hz: 60, rotation: 1 });
  assert.equal(turnedScreen(screen(3, 2, true, { width: 1080, height: 1920, rotation: 1 }), 0).width, 1920);
  assert.equal("stream" in turnedScreen(landscape, 1), false);
});

test("a size is turned to suit the display it is for", () => {
  assert.deepEqual(sizeFor(2560, 1440, 0), { width: 2560, height: 1440 });
  assert.deepEqual(sizeFor(2560, 1440, 1), { width: 1440, height: 2560 });
  assert.deepEqual(sizeFor(1440, 2560, 0), { width: 2560, height: 1440 });
  const upright = screen(3, 2, true, { width: 1080, height: 1920, rotation: 1 });
  assert.deepEqual([sizedScreen(upright, 2560, 1440).width, sizedScreen(upright, 2560, 1440).height], [1440, 2560]);
  assert.deepEqual(parseSize("2560x1440"), { width: 2560, height: 1440 });
  assert.equal(parseSize("custom"), undefined);
});

test("only a virtual display can be turned, and the other choices say why they are off", () => {
  const physical = { virtual: false, width: 1920, height: 1080, rotation: 0 };
  const reasons = orientationReasons(physical, "");
  assert.equal(reasons[0], "");
  assert.match(reasons[1], /Only (?:a virtual display|virtual displays) can be turned/);
  const virtual = { ...physical, virtual: true };
  assert.deepEqual(Object.values(orientationReasons(virtual, "")), ["", ""]);
  assert.match(orientationReasons(virtual, "Only the owner can change a virtual display.")[1], /Only the owner/);
  assert.equal(orientationReasons(virtual, "Only the owner can change a virtual display.")[0], "");
});

test("a size that cannot be used says why", () => {
  assert.equal(sizeReason(2560, 1440, false), "");
  assert.match(sizeReason(5120, 2880, false), /4096/);
  assert.match(sizeReason(300, 200, false), /360/);
  assert.match(sizeReason(400, 400, true), /virtual display starts at 480/i);
  assert.equal(sizeReason(400, 400, false), "");
});

test("a size above the display's own is streamed at that size, and a portrait display takes it turned", () => {
  const at = (viewer: Record<string, unknown>, portrait = false) =>
    streamConfig({}, {}, { stream_bitrate_auto: true, screenWidth: 1920, screenHeight: 1080, ...viewer }, "full", { portrait }).config.split(" ");
  const common = at({ stream_resolution: "2560x1440" });
  assert.deepEqual(common.slice(0, 2), ["2560", "1440"]);
  assert.equal(common[12], "1", "the size is a box to fit");
  assert.equal(common[13], "1", "the frame may be larger than the display: the choice is kept, not clamped to 1080p");
  const typed = at({ stream_resolution: "custom", stream_custom_width: 3000, stream_custom_height: 1800 });
  assert.deepEqual([typed[0], typed[1], typed[13]], ["3000", "1800", "1"]);
  assert.deepEqual(at({ stream_resolution: "2560x1440" }, true).slice(0, 2), ["1440", "2560"]);
  assert.deepEqual(at({ stream_resolution: "custom", stream_custom_width: 1080, stream_custom_height: 1920 }, false).slice(0, 2), ["1080", "1920"]);
  // Matching this screen was already allowed to upscale and still is.
  assert.equal(at({ stream_resolution: "device" })[13], "1");
  // Auto never upscales: it is the computer's own size, chosen for the viewer.
  assert.equal(at({ stream_resolution: "auto" })[13], "0");
});
