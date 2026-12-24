// Bridge protocol compatibility of releases (packages/shared/releases.ts) and the protocol the dashboard sends hosts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BRIDGE_PROTOCOL, manifestProtocol, parseManifest, protocolCompatible } from "@remote/shared/releases";
import { buildManifest } from "../../../.github/release-manifest.mjs";

const base = { schema: 1, product: "remote", channel: "stable", version: "1.2.3", commit: "a".repeat(40), engineCommit: "b".repeat(40),
  files: [{ name: "Connect-Setup-1.2.3-x64.exe", size: 41, sha256: "c".repeat(64) }] };

test("release manifests record the bridge protocol and older ones read as protocol 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-protocol-"));
  try {
    writeFileSync(join(dir, "Connect-Setup-1.2.3-x64.exe"), "installer");
    assert.equal(buildManifest({ app: "connect", dir, version: "1.2.3", commit: "a".repeat(40), engineCommit: "b".repeat(40) }).protocol, BRIDGE_PROTOCOL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const legacy = parseManifest(JSON.stringify(base), "connect");
  assert.ok(typeof legacy !== "string");
  assert.equal(manifestProtocol(legacy), 1);
  const next = parseManifest(JSON.stringify({ ...base, protocol: 2 }), "connect");
  assert.ok(typeof next !== "string" && manifestProtocol(next) === 2);
  for (const protocol of [0, -1, 1.5, "2", null]) assert.equal(typeof parseManifest(JSON.stringify({ ...base, protocol }), "connect"), "string", String(protocol));
});

test("hosts install only releases their dashboard's protocol serves, or their own while it is unknown", () => {
  assert.ok(protocolCompatible({ protocol: 2 }, 2, 1), "the dashboard already speaks the new protocol");
  assert.ok(!protocolCompatible({ protocol: 2 }, 1, 1), "the dashboard is older than the release");
  assert.ok(!protocolCompatible({ protocol: 1 }, 2, 2), "the dashboard has moved on");
  assert.ok(protocolCompatible({}, undefined, 1), "no dashboard yet: same protocol as the running app");
  assert.ok(!protocolCompatible({ protocol: 2 }, undefined, 1));
});
