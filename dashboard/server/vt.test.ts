// The terminal page's screen (src/lib/vt.ts): what a Windows pseudoconsole sends, drawn as a terminal would.
import assert from "node:assert/strict";
import test from "node:test";
import { chunks, keyInput, leavesTerminal, PALETTE, Screen, SCROLLBACK } from "../src/lib/vt.ts";

const key = (k: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}, app = false) =>
  keyInput({ key: k, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods }, app);

test("text wraps, scrolls into the scrollback and keeps a character split across writes", () => {
  const s = new Screen(20, 5);
  s.write("PS C:\\Users\\owner> dir\r\n");
  assert.equal(s.text(0), "PS C:\\Users\\owner> d");
  assert.equal(s.text(1), "ir");
  assert.deepEqual([s.x, s.y], [0, 2]);
  const euro = new TextEncoder().encode("€");
  s.write(euro.subarray(0, 1));
  s.write(euro.subarray(1));
  assert.equal(s.text(2), "€");
  s.write("\r\na\r\nb\r\nc\r\nd");
  assert.equal(s.scrollback.length, 2);
  assert.equal(s.scrollback[0].map(c => c.ch).join("").trim(), "PS C:\\Users\\owner> d");
  assert.equal(s.text(4), "d");
  for (let i = 0; i < SCROLLBACK + 50; i++) s.write("x\r\n");
  assert.equal(s.scrollback.length, SCROLLBACK, "the scrollback is bounded");
});

test("cursor moves, erases, inserts and scroll regions follow the pseudoconsole's redraws", () => {
  const s = new Screen(20, 6);
  s.write("\u001b[2J\u001b[H");
  s.write("\u001b[3;5Hhello\u001b[1;1Htop");
  assert.equal(s.text(2), "    hello");
  assert.equal(s.text(0), "top");
  s.write("\u001b[3;6H\u001b[K");
  assert.equal(s.text(2), "    h");
  s.write("\u001b[3;1H\u001b[2Pab\u001b[1@");
  assert.equal(s.text(2), "ab h");
  s.write("\u001b[3;1H\u001b[3X");
  assert.equal(s.text(2), "   h");
  s.write("\u001b[1;3H\u001b[1J");
  assert.equal(s.text(0), "");
  // A scroll region keeps lines outside it, and keeps the scrollback out of it.
  s.write("\u001b[2J\u001b[1;1H1\u001b[2;1H2\u001b[3;1H3\u001b[4;1H4\u001b[2;3r\u001b[3;1H\n");
  assert.deepEqual([s.text(0), s.text(1), s.text(2), s.text(3)], ["1", "3", "", "4"]);
  assert.equal(s.scrollback.length, 0);
  s.write("\u001b[r\u001b[1;1H\u001b[1L");
  assert.deepEqual([s.text(0), s.text(1)], ["", "1"]);
  s.write("\u001b[1M");
  assert.equal(s.text(0), "1");
  // Moves stop at the edges, and absurd counts are clamped.
  s.write("\u001b[999;999H");
  assert.deepEqual([s.x, s.y], [19, 5]);
  s.write("\u001b[99999999999A\u001b[99999999999D");
  assert.deepEqual([s.x, s.y], [0, 0]);
  s.write("\u001b7\u001b[4;4H\u001b8");
  assert.deepEqual([s.x, s.y], [0, 0]);
});

test("colours and attributes, including 256 and true colour, and modes the keyboard needs", () => {
  const s = new Screen(20, 3);
  s.write("\u001b[1;31mred\u001b[0m \u001b[38;5;196mx\u001b[48;2;1;2;3my\u001b[7mz\u001b[m.");
  const row = s.lines[0];
  assert.deepEqual(row[0].style, { bold: true, fg: PALETTE[1] });
  assert.equal(row[1].style, row[0].style, "cells of one style share it, so runs join");
  assert.deepEqual(row[3].style, {});
  assert.equal(row[4].style.fg, "rgb(255,0,0)");
  assert.equal(row[5].style.bg, "rgb(1,2,3)");
  assert.equal(row[6].style.inverse, true);
  assert.deepEqual(Screen.runs(row.slice(0, 4)).map(r => r.text), ["red", " "]);
  s.write("\u001b[?25l\u001b[?1h\u001b[?2004h");
  assert.equal(s.cursorVisible, false);
  assert.equal(s.appCursor, true);
  assert.equal(s.bracketedPaste, true);
  s.write("\u001b[?1049hALT\u001b[?1049l");
  assert.equal(s.text(0).startsWith("red"), true, "the alternate screen gives the main one back");
});

test("titles, hyperlinks and clipboard requests are dropped, and only position and attributes are answered", () => {
  const answers: string[] = [];
  const s = new Screen(30, 3, a => answers.push(a));
  s.write("\u001b]0;Fake title\u0007\u001b]52;c;ZXZpbA==\u001b\\\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007");
  assert.equal(s.text(0), "link");
  s.write("\u001bP1$r0m\u001b\\");
  assert.equal(s.text(0), "link");
  s.write("\u001b[6n\u001b[c\u001b[5n\u001b[>c\u001b[21t");
  assert.deepEqual(answers, ["\u001b[1;5R", "\u001b[?1;0c", "\u001b[0n", "\u001b[>0;10;1c"]);
  // An endless sequence can't grow without limit.
  s.write("\u001b[" + "1;".repeat(100) + "m" + "ok");
  assert.equal(s.text(0), "linkok");
});

test("resizing keeps the cursor's line on screen", () => {
  const s = new Screen(20, 5);
  s.write("a\r\nb\r\nc\r\nd\r\ne");
  s.resize(10, 3);
  assert.deepEqual([s.text(0), s.text(1), s.text(2)], ["c", "d", "e"]);
  assert.equal(s.scrollback.length, 2);
  s.resize(30, 6);
  assert.equal(s.lines.length, 6);
  assert.equal(s.lines[0].length, 30);
});

test("resizing on the alternate screen resizes the main screen too, so returning to it and writing works", () => {
  for (const [cols, rows] of [[10, 8], [40, 3]]) {
    const s = new Screen(20, 5);
    s.write("a\r\nb\r\nc\r\nd\r\ne");
    s.write("\u001b[?1049h");
    s.resize(cols, rows);
    s.write("\u001b[?1049l");
    assert.equal(s.lines.length, rows);
    for (const l of s.lines) assert.equal(l.length, cols);
    // Writing on a new row, and on every row, of the restored screen doesn't throw.
    s.write("\r\n".repeat(rows + 2) + "x".repeat(cols + 3));
    s.write("\u001b[" + rows + ";" + cols + "Hz");
    assert.equal(s.lines.length, rows);
    assert.ok(s.y < rows && s.x < cols);
  }
  const s = new Screen(20, 5);
  s.write("a\r\nb\r\nc\r\nd\r\ne\u001b[?1049h");
  s.resize(20, 3);
  s.write("\u001b[?1049l");
  assert.deepEqual([s.text(0), s.text(1), s.text(2)], ["c", "d", "e"], "rows that no longer fit go to the history");
  assert.deepEqual(s.scrollback.map(l => l[0].ch), ["a", "b"]);
});

test("keys send what a Windows console expects, and copy and paste stay with the browser", () => {
  assert.equal(key("Enter"), "\r");
  assert.equal(key("Backspace"), "\u007f");
  assert.equal(key("c", { ctrlKey: true }), "\u0003");
  assert.equal(key("C", { ctrlKey: true, shiftKey: true }), undefined);
  assert.equal(key("v", { ctrlKey: true }), undefined);
  assert.equal(key("ArrowUp"), "\u001b[A");
  assert.equal(key("ArrowUp", {}, true), "\u001bOA");
  assert.equal(key("ArrowLeft", { ctrlKey: true }), "\u001b[1;5D");
  assert.equal(key("Delete"), "\u001b[3~");
  assert.equal(key("F1"), "\u001bOP");
  assert.equal(key("F12"), "\u001b[24~");
  assert.equal(key("Tab", { shiftKey: true }), "\u001b[Z");
  assert.equal(key("x", { altKey: true }), "\u001bx");
  assert.equal(key("a"), undefined, "typing goes through the input field");
  assert.equal(key("a", { metaKey: true }), undefined);
});

test("Tab completes in the shell, and Ctrl+Shift+F6 leaves the terminal without sending anything", () => {
  assert.equal(key("Tab"), "\t");
  assert.equal(key("Tab", { shiftKey: true }), "\u001b[Z");
  const leave = { key: "F6", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false };
  assert.equal(leavesTerminal(leave), true);
  assert.equal(key("F6", { ctrlKey: true, shiftKey: true }), undefined);
  assert.equal(leavesTerminal({ ...leave, shiftKey: false }), false);
  assert.equal(key("F6", { ctrlKey: true }), "\u001b[17;5~", "other F6 chords still reach the shell");
});

test("input is split into pieces the server accepts, never inside a character and without NULs", () => {
  const text = "a".repeat(4095) + "€" + "b\u0000c";
  const pieces = chunks(text, 4096);
  assert.equal(pieces.join(""), "a".repeat(4095) + "€bc");
  for (const p of pieces) assert.ok(new TextEncoder().encode(p).length <= 4096);
  assert.equal(pieces[0], "a".repeat(4095));
  assert.deepEqual(chunks("", 10), []);
});
