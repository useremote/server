import assert from "node:assert/strict";
import test from "node:test";
import { combos, comboLines } from "../src/lib/shortcuts.ts";

test("every combo sends keys the host accepts, in order, and releases them in reverse", () => {
  assert.deepEqual(comboLines("Alt+Tab"), ["down 18", "down 9", "up 9", "up 18"]);
  assert.deepEqual(comboLines("Win+Shift+S"), ["down 91", "down 16", "down 83", "up 83", "up 16", "up 91"]);
  assert.deepEqual(comboLines("Ctrl+Alt+Del"), ["attention"]);
  assert.equal(comboLines("Format+C"), undefined);
  for (const combo of combos) {
    const lines = comboLines(combo.id)!;
    assert.ok(lines.length > 0, combo.id);
    for (const line of lines) assert.match(line, /^(attention|(down|up) (\d+))$/);
    for (const code of combo.codes ?? []) assert.ok(code >= 8 && code <= 254, combo.id);
  }
});
