import assert from "node:assert/strict";
import { test } from "node:test";
import { testValue } from "./testing.ts";

test("REMOTE_TEST_ variables count only in a test run", () => {
  const { NODE_TEST_CONTEXT } = process.env;
  process.env.REMOTE_TEST_SOMETHING_MS = "5";
  try {
    assert.equal(testValue("SOMETHING_MS"), "5");
    delete process.env.NODE_TEST_CONTEXT;
    assert.equal(testValue("SOMETHING_MS"), undefined);
    process.env.REMOTE_TEST = "1";
    assert.equal(testValue("SOMETHING_MS"), "5");
  } finally {
    delete process.env.REMOTE_TEST;
    process.env.NODE_TEST_CONTEXT = NODE_TEST_CONTEXT;
  }
});
