import assert from "node:assert/strict";
import { test } from "node:test";
import { RelativeMotion } from "../src/lib/relative-motion.ts";

test("slow relative movement accumulates on each axis only during the same capture", () => {
  const motion = new RelativeMotion();
  let x = 0, y = 0;
  for (let i = 0; i < 10; i++) {
    const [dx, dy] = motion.move(1, -2, 0.1);
    x += dx;
    y += dy;
  }
  assert.deepEqual([x, y], [1, -2]);
  motion.move(4, 4, 0.1);
  motion.reset();
  assert.deepEqual(motion.move(2, 2, 0.1), [0, 0]);
});
