import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloudflareLinks, findLinks, linkOrigin, noteLink, pointsHere, tailscaleLinks } from "./links.ts";

test("only a proxy to this port on this computer points here", () => {
  for (const t of ["http://localhost:5173", "http://127.0.0.1:5173/", "http://[::1]:5173"]) assert.ok(pointsHere(t, 5173), t);
  for (const t of ["https://127.0.0.1:8470", "http://localhost:5174", "http://192.168.1.20:5173", "http_status:404", ""]) assert.ok(!pointsHere(t, 5173), t);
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

test("a proxied request leaves its name, a direct one or a known one doesn't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-links-"));
  const req = (host: string, forwarded = true, from = "127.0.0.1") =>
    ({ headers: { host, ...(forwarded ? { "x-forwarded-for": "203.0.113.7" } : {}) }, socket: { remoteAddress: from } }) as unknown as IncomingMessage;
  const names = async () => (await findLinks(dir, 1)).filter((l) => !l.sure).map((l) => l.origin);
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
    assert.equal((await findLinks(dir, 1, t)).filter((l) => !l.sure).length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
