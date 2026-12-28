import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloudflareLinks, findLinks, forgetLink, linkOrigin, noteLink, pointsHere, rememberLink, tailscaleLinks, type Found } from "./links.ts";

/** Never the tunnels of the computer the tests run on. */
const none = { look: async () => [] };

test("only a proxy to this port on this computer points here", () => {
  for (const t of ["http://localhost:5173", "http://127.0.0.1:5173/", "http://[::1]:5173", "https://localhost:5173", "https+insecure://127.0.0.1:5173"]) assert.ok(pointsHere(t, 5173), t);
  for (const t of ["https://127.0.0.1:8470", "http://localhost:5174", "https://localhost", "https+insecure://192.168.1.20:5173", "tcp://localhost:5173", "http://192.168.1.20:5173", "http_status:404", ""]) assert.ok(!pointsHere(t, 5173), t);
});

test("names that aren't a full domain are left out", () => {
  assert.equal(linkOrigin("Remote.Example.com"), "https://remote.example.com");
  for (const n of ["", "*.example.com", "localhost", "127.0.0.1", "a.com/x", "a.com@b.com", "<b>.com", "a..com"]) assert.equal(linkOrigin(n), null, n);
});

test("reads what cloudflared and Tailscale say", () => {
  const ingress = [
    { hostname: "other.example.com", path: null, service: "https://127.0.0.1:8470" },
    { hostname: "remote.example.com", path: null, service: "http://localhost:5173" },
    { hostname: "part.example.com", path: "/x", service: "http://localhost:5173" },
    { hostname: "", path: null, service: "http_status:404" },
  ];
  assert.deepEqual(cloudflareLinks({ version: 3, config: { ingress } }, 5173), [{ origin: "https://remote.example.com", by: "Cloudflare Tunnel", sure: true }]);
  const web = { "pc.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:5173" } } }, "pc.tail1.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } };
  assert.deepEqual(tailscaleLinks({ Web: web }, 5173), [{ origin: "https://pc.tail1.ts.net", by: "Tailscale", sure: true }]);
  for (const v of [null, {}, [], "x"]) assert.deepEqual([...cloudflareLinks(v, 5173), ...tailscaleLinks(v, 5173)], []);
});

test("a Tailscale address over plain http is named as one, and is never kept", async () => {
  const site = { Handlers: { "/": { Proxy: "http://127.0.0.1:5173" } } };
  // What `tailscale serve --http=8080 5173` leaves.
  const plain = { TCP: { "8080": { HTTP: true } }, Web: { "pc.tail1.ts.net:8080": site } };
  assert.deepEqual(tailscaleLinks(plain, 5173), [{ origin: "https://pc.tail1.ts.net:8080", by: "Tailscale", sure: true, insecure: "http://pc.tail1.ts.net:8080", serve: 443 }]);
  assert.equal(tailscaleLinks({ TCP: { "80": { HTTP: true }, "443": { TCPForward: "127.0.0.1:22" } }, Web: { "pc.tail1.ts.net:80": site } }, 5173)[0]!.serve, 8443, "a port with something on it is left alone");
  const secure = { origin: "https://pc.tail1.ts.net", by: "Tailscale", sure: true };
  assert.deepEqual(tailscaleLinks({ TCP: { "8080": { HTTP: true }, "443": { HTTPS: true } }, Web: { ...plain.Web, "pc.tail1.ts.net:443": site } }, 5173), [secure]);
  assert.deepEqual(tailscaleLinks({ Foreground: { a: { TCP: { "443": { HTTPS: true } }, Web: { "pc.tail1.ts.net:443": site } } } }, 5173), [secure], "one that runs in a terminal");
  assert.deepEqual(tailscaleLinks({ TCP: { "443": { HTTPS: true } }, Web: { "pc.tail1.ts.net:443": site }, AllowFunnel: { "pc.tail1.ts.net:443": true } }, 5173), [{ ...secure, by: "Tailscale Funnel" }]);

  const dir = mkdtempSync(join(tmpdir(), "remote-links-"));
  const list = async (status: unknown) => (await findLinks(dir, 5173, { look: async () => tailscaleLinks(status, 5173) })).map((l) => l.origin);
  try {
    // Kept by an earlier version.
    writeFileSync(join(dir, "links.json"), JSON.stringify({ found: [{ origin: "https://pc.tail1.ts.net:8080", by: "Tailscale" }], hidden: [] }));
    assert.deepEqual(await list(plain), ["https://pc.tail1.ts.net:8080"]);
    assert.deepEqual(await list({}), [], "it is gone once it no longer leads here");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a proxied request leaves its name, a direct one or a known one doesn't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-links-"));
  const req = (host: string, forwarded = true, from = "127.0.0.1") =>
    ({ headers: { host, ...(forwarded ? { "x-forwarded-for": "203.0.113.7" } : {}) }, socket: { remoteAddress: from } }) as unknown as IncomingMessage;
  const names = async () => (await findLinks(dir, 1, none)).filter((l) => !l.sure).map((l) => l.origin);
  try {
    let t = Date.now();
    noteLink(req("direct.example.com", false), dir, "", t);
    noteLink(req("lan.example.com", true, "192.168.1.9"), dir, "", t);
    noteLink(req("mine.example.com"), dir, "https://mine.example.com", t);
    assert.deepEqual(await names(), []);
    noteLink(req("remote.example.com"), dir, "", t);
    noteLink(req("soon.example.com"), dir, "", t + 1);
    assert.deepEqual(await names(), ["https://remote.example.com"], "at most one write every ten seconds");
    for (let i = 0; i < 7; i++) noteLink(req(`n${i}.example.com`), dir, "", (t += 20_000));
    assert.equal((await findLinks(dir, 1, { now: t, ...none })).filter((l) => !l.sure).length, 5);
    // One that came through long ago still shows, but not as leading here.
    const later = await findLinks(dir, 1, { now: t + 30 * 24 * 60 * 60_000, look: async () => [] });
    assert.deepEqual([later.length, later.some((l) => l.detected)], [5, false]);
    assert.deepEqual(await findLinks(dir, 1, { now: t + 100 * 24 * 60 * 60_000, look: async () => [] }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("addresses found before stay in the list, and a deleted one stays away until it is looked for again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-links-"));
  const A: Found = { origin: "https://a.example.com", by: "Cloudflare Tunnel", sure: true }, B: Found = { origin: "https://b.example.com", by: "Tailscale", sure: true };
  let now = [A, B];
  const list = async (refresh = false) => (await findLinks(dir, 1, { look: async () => now, refresh })).map((l) => `${l.origin.slice(8, 9)} ${l.detected ? "now" : "before"} ${l.by}`);
  try {
    assert.deepEqual(await list(), ["a now Cloudflare Tunnel", "b now Tailscale"]);
    now = [B];
    assert.deepEqual(await list(), ["b now Tailscale", "a before Cloudflare Tunnel"]);
    forgetLink(dir, A.origin);
    forgetLink(dir, B.origin);
    assert.deepEqual(await list(), [], "also the one the tunnel still names");
    assert.deepEqual(await list(true), ["b now Tailscale"], "the other one no longer leads here");
    assert.deepEqual(await list(), ["b now Tailscale"], "and it stays back");
    forgetLink(dir, B.origin);
    now = [];
    rememberLink(dir, B.origin);
    assert.deepEqual(await list(), ["b before "], "connecting it puts it back");
    // Neither list grows without end.
    for (let i = 0; i < 70; i++) { rememberLink(dir, `https://n${i}.example.com`); if (i < 60) forgetLink(dir, `https://x${i}.example.com`); }
    const saved = JSON.parse(readFileSync(join(dir, "links.json"), "utf8")) as { found: unknown[]; hidden: unknown[] };
    assert.deepEqual([saved.found.length, saved.hidden.length], [20, 50]);
    // A damaged or edited file never puts anything but a web address in the list.
    writeFileSync(join(dir, "links.json"), JSON.stringify({ found: [{ origin: "javascript:alert(1)" }, null, { origin: "https://ok.example.com", by: 7 }], hidden: "x" }));
    assert.deepEqual((await findLinks(dir, 1, { look: async () => [] })).map((l) => l.origin), ["https://ok.example.com"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting an address a request came for forgets the request too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-links-"));
  const req = { headers: { host: "seen.example.com", "x-forwarded-for": "203.0.113.7" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  const names = async (refresh = false) => (await findLinks(dir, 1, { look: async () => [], refresh })).map((l) => l.origin);
  try {
    const later = Date.now() + 3600_000;
    noteLink(req, dir, "", later);
    assert.deepEqual(await names(), ["https://seen.example.com"]);
    forgetLink(dir, "https://seen.example.com");
    assert.deepEqual([await names(), await names(true)], [[], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
