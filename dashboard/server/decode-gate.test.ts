// The viewer's limit on frames waiting in the decoder (src/lib/decode-gate.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DecodeGate } from "../src/lib/decode-gate.ts";

test("a decoder that keeps up gets every frame, and a short burst is no backlog", () => {
  let asked = 0;
  const gate = new DecodeGate(() => asked++);
  for (let i = 0; i < 100; i++) assert.equal(gate.arrived(i === 0, i % 9, 60, i * 16), "decode");
  assert.equal(gate.arrived(false, 14, 143, 2000), "decode", "14 frames are a tenth of a second at 143 fps");
  assert.equal(asked, 0);
});

test("a decoder that falls behind drops frames until a keyframe, then starts from it", () => {
  let asked = 0;
  const gate = new DecodeGate(() => asked++);
  assert.equal(gate.arrived(false, 16, 143, 0), "drop");
  // The queue drains meanwhile, but a delta has nothing to build on.
  for (let t = 7; t < 240; t += 7) assert.equal(gate.arrived(false, 0, 143, t), "drop");
  assert.equal(asked, 1);
  gate.arrived(false, 0, 143, 260);
  assert.equal(asked, 2, "asked again while none came");
  assert.equal(gate.arrived(true, 3, 143, 270), "restart", "what still waits is older than the keyframe");
  assert.equal(gate.arrived(false, 1, 143, 277), "decode");
});

test("a keyframe behind an empty queue needs no restart", () => {
  const gate = new DecodeGate(() => {});
  gate.arrived(false, 20, 60, 0);
  assert.equal(gate.arrived(true, 0, 60, 300), "decode");
});
