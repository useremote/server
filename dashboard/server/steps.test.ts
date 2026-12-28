import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { answer, finish, note, recorded, step, typed } from "./steps.ts";

test("checks that run together keep their own lines, also after an await", async () => {
  const a: string[] = [], b: string[] = [];
  await Promise.all([
    recorded(a, async () => {
      await step("Connect to x", () => wait(20), () => "connected");
      note("last");
    }),
    recorded(b, async () => {
      step("Read y", () => 3, (n) => `${n} bytes`);
      await wait(5);
      await step(typed("tool", ["-a", "two words"]), async () => ({ code: 0, stdout: "ok\r\n" }), answer);
    }),
  ]);
  assert.match(a.join("|"), /^Connect to x: connected, \d+ ms\|last$/);
  assert.match(b.join("|"), /^Read y: 3 bytes\|\$ tool -a "two words"\| {2}ok\| {2}Exit code 0/);
});

test("a step that throws says why and still throws, and nothing is kept outside a check", async () => {
  const lines: string[] = [];
  const throws = (did: string, error: Error) => assert.throws(() => recorded(lines, () => step(did, () => { throw error; }, () => "")), error);
  throws("Read z", Object.assign(new Error("open C:\\z"), { code: "ENOENT", errno: -4058 }));
  throws("Write z", Object.assign(new Error("open C:\\z"), { code: "EPERM", errno: -4048 }));
  throws("Ask z", Object.assign(new Error("file is not a database"), { code: "ERR_SQLITE_ERROR" }));
  await assert.rejects(recorded(lines, () => step("GET q", async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); }, () => "")));
  // A busy computer can take a millisecond.
  assert.deepEqual(lines.map(l => l.replace(/, \d+ ms$/, "")), ["Read z: not there", "Write z: EPERM", "Ask z: file is not a database", "GET q: ENOTFOUND"]);
  assert.equal(step("Read", () => 1, () => ""), 1);
});

test("long answers are counted, and private parts go before a line is cut", () => {
  assert.equal(answer({ code: 0, stdout: "x\n".repeat(150) }), "150 lines\nExit code 0");
  assert.equal(answer({ code: 0, stdout: "x".repeat(700) }), "1 line\nExit code 0");
  assert.equal(answer({ code: 1, stdout: "" }), "Exit code 1");
  const out = finish(["a".repeat(1195) + " me@example.com", ...Array<string>(60).fill("x"), "Result: y"], (t) => t.replace(/me@\S+/g, "[email]"));
  assert.ok(!out.join().includes("me@"));
  assert.deepEqual([out.length, out.at(-2), out.at(-1)], [40, "(23 more lines)", "Result: y"]);
});
