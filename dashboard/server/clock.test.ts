// Every time the dashboard shows goes through src/lib/clock.ts. Run with the server's tests: node --test dashboard/server/*.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDateTime, formatWhen } from "../src/lib/clock.ts";

const at = (...parts: [number, number, number, number, number]) => new Date(...parts).getTime();
const time = (ms: number) => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(ms);
const day = (ms: number) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(ms);
const date = (ms: number) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(ms);

test("a time reads the way people say it", () => {
  const now = at(2026, 11, 28, 14, 30);
  assert.equal(formatWhen(now, now), "Just now");
  assert.equal(formatWhen(now - 59_000, now), "Just now");
  assert.equal(formatWhen(now - 60_000, now), "1 minute ago");
  assert.equal(formatWhen(now - 59 * 60_000, now), "59 minutes ago");
  const morning = at(2026, 11, 28, 9, 5), last = at(2026, 11, 27, 23, 59), earlier = at(2026, 11, 24, 14, 5), old = at(2025, 11, 24, 14, 5);
  assert.equal(formatWhen(morning, now), `Today at ${time(morning)}`);
  assert.equal(formatWhen(last, now), `Yesterday at ${time(last)}`);
  assert.equal(formatWhen(earlier, now), `${day(earlier)} at ${time(earlier)}`);
  assert.equal(formatWhen(old, now), `${date(old)} at ${time(old)}`, "another year is named");
});

test("yesterday follows the calendar, not 24 hours", () => {
  const now = at(2027, 0, 1, 1, 30), before = at(2026, 11, 31, 23, 0);
  assert.equal(formatWhen(before, now), `Yesterday at ${time(before)}`);
  assert.equal(formatWhen(at(2026, 11, 30, 23, 0), now), `${date(at(2026, 11, 30, 23, 0))} at ${time(at(2026, 11, 30, 23, 0))}`);
});

test("inside a sentence it starts in lower case, and only its own words change", () => {
  const now = at(2026, 11, 28, 14, 30), morning = at(2026, 11, 28, 9, 5), earlier = at(2026, 11, 24, 14, 5);
  assert.equal(formatWhen(now, now, true), "just now");
  assert.equal(formatWhen(morning, now, true), `today at ${time(morning)}`);
  assert.equal(formatWhen(earlier, now, true), `${day(earlier)} at ${time(earlier)}`);
});

test("clocks a little apart still say now, and a time to come is shown in full", () => {
  const now = at(2026, 11, 28, 14, 30);
  assert.equal(formatWhen(now + 30_000, now), "Just now");
  assert.equal(formatWhen(now + 3600_000, now), formatDateTime(now + 3600_000));
});

test("something that isn't a time shows nothing", () => {
  for (const value of ["", null, undefined, "last week"]) assert.equal(formatWhen(value), "");
});
