// The dashboard at http://localhost moves to https only in a browser that accepts the certificate (src/lib/https-here.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveToHttps } from "../src/lib/https-here.ts";

function page(url: string) {
  const { protocol, hostname, port, pathname, search, hash } = new URL(url);
  const moved: string[] = [];
  const place = { protocol, hostname, port, pathname, search, hash, replace: (to: string) => void moved.push(to) };
  return { place, moved };
}

test("moves with the path and the setup code when https answers", async () => {
  const asked: string[] = [];
  const { place, moved } = page("http://localhost:5176/connect/a?access=view#code");
  const accepts = (async (url: string) => { asked.push(url); return {}; }) as unknown as typeof fetch;
  assert.equal(await moveToHttps(place, accepts), true);
  assert.deepEqual(asked, ["https://localhost:5176/"]);
  assert.deepEqual(moved, ["https://localhost:5176/connect/a?access=view#code"]);
});

test("keeps the port when it is the usual one of either scheme, so nothing goes to another program", async () => {
  for (const [from, to] of [["http://localhost/#setup=code", "https://localhost:80/#setup=code"], ["http://localhost:443/#setup=code", "https://localhost/#setup=code"]] as const) {
    const asked: string[] = [];
    const { place, moved } = page(from);
    assert.equal(await moveToHttps(place, (async (url: string) => { asked.push(url); return {}; }) as unknown as typeof fetch), true);
    assert.deepEqual([asked, moved], [[to.split("#")[0]], [to]]);
  }
});

test("stays when the browser refuses the certificate", async () => {
  const { place, moved } = page("http://localhost:5176/");
  const refuses = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
  assert.equal(await moveToHttps(place, refuses), false);
  assert.deepEqual(moved, []);
});

test("never looks from https or from any other address", async () => {
  const never = (() => assert.fail("nothing to ask")) as unknown as typeof fetch;
  for (const url of ["https://localhost:5176/", "https://remote.example.com/", "http://192.168.1.5:5176/", "http://127.0.0.1:5176/"]) {
    const { place, moved } = page(url);
    assert.equal(await moveToHttps(place, never), false);
    assert.deepEqual(moved, []);
  }
});
