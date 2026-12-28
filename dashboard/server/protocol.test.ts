// What this dashboard and Remote Connect must agree on, against protocol/ (the same folder in useremote/connect, whose
// tests check its own source against it), and the protocol number in release manifests.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as files from "@remote/shared/files";
import * as releases from "@remote/shared/releases";
import * as terminal from "@remote/shared/terminal";
import * as transfer from "@remote/shared/transfer";
import * as wake from "@remote/shared/wake";
import { ENGINE_STATS_MAX } from "@remote/engine-client";
import { buildManifest } from "../../.github/release-manifest.mjs";

const dir = mkdtempSync(join(tmpdir(), "remote-protocol-"));
process.env.REMOTE_AUTH_FILE = join(dir, "auth.json");
const { Close } = await import("./host-state.ts");
const { UAC_TAG } = await import("./host-message.ts");
const { EnrollClose } = await import("./pairing.ts");
const { CODE_PREFIX, SECRET_BYTES, MAX_CODE_LENGTH, decodeCode, encodeCode, enrollId, enrollProof } = await import("./pairing-code.ts");
const { pinOf } = await import("./pairing-pin.ts");
const { POWER_ACTIONS } = await import("./power.ts");
const { MAX_UAC_FRAME, MAX_UAC_PAYLOAD } = await import("./uac-channel.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const protocol = JSON.parse(readFileSync(new URL("../../protocol/protocol.json", import.meta.url), "utf8"));
const source = (name: string) => readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8");
const sorted = (list: Iterable<string>) => [...new Set(list)].sort();

test("every op this server sends Remote Connect is in protocol.json, and nothing else is", () => {
  const sent = ["devices", "pairing", "files", "terminal", "transfer", "power", "wake", "uac"]
    .flatMap(name => [...source(name).matchAll(/JSON\.stringify\(\{ op: "([a-z-]+)"/g)].map(m => m[1]!));
  for (const op of ["files-open", "files", "files-close", "terminal-open", "terminal-input", "terminal-resize", "terminal-close"]) {
    assert.ok(sent.includes(op), `${op} is no longer found; update this test`);
  }
  assert.deepEqual(sorted(sent), sorted([...protocol.bridge.toHost, ...protocol.bridge.toHostElsewhere]));
});

test("every op Remote Connect sends is read here", () => {
  const read = ["devices", "host-link", "pairing", "files", "terminal", "transfer", "uac"].map(source).join("\n");
  for (const op of [...protocol.bridge.fromHost, ...protocol.bridge.fromHostElsewhere]) {
    assert.ok(read.includes(`case "${op}"`) || read.includes(`op === "${op}"`) || read.includes(`op !== "${op}"`), op);
  }
  const text = source("host-message");
  assert.deepEqual(protocol.bridge.fromHostText.filter((t: string) => !text.includes(`text === "${t}"`) && !text.includes(`text.startsWith("${t} ")`)), []);
});

test("protocol numbers and close codes", () => {
  const { bridge } = protocol;
  assert.equal(releases.BRIDGE_PROTOCOL, bridge.protocol);
  assert.deepEqual([Close.replaced, Close.removed], [bridge.closeCodes.replaced, bridge.closeCodes.removed]);
  assert.equal(Close.serverStopped, bridge.closeCodes.serverStopped);
  assert.deepEqual([EnrollClose.refused, EnrollClose.update], [bridge.closeCodes.codeRefused, bridge.closeCodes.updateNeeded]);
  assert.match(source("pairing"), new RegExp(`\\bv !== ${bridge.enrollVersion}\\b`), "the enrollment version this server takes");
});

test("pairing codes: the format, the vectors and the proofs", () => {
  const p = protocol.pairing;
  assert.deepEqual([CODE_PREFIX, SECRET_BYTES], [p.codePrefix, p.secretBytes]);
  assert.equal(MAX_CODE_LENGTH, p.codePrefix.length + Math.ceil((1 + p.secretBytes + p.pinBytes + p.originMaxBytes + p.checkBytes) * 4 / 3));
  const secret = Buffer.from(p.secret, "hex");
  for (const v of [p.pinned, p.local]) {
    assert.equal(encodeCode({ origin: v.origin, secret, pin: v.pin }), v.code);
    assert.deepEqual(decodeCode(v.code), { origin: v.origin, secret, pin: v.pin });
    assert.equal(enrollId(secret, p.nonce, v.origin, v.pin), v.id);
  }
  assert.equal(enrollProof(secret, p.nonce, p.pinned.origin, p.pinned.pin), p.pinned.proof);
  assert.ok(source("pairing-code").includes(`"${p.idLabel}"`) && source("pairing-code").includes(`"${p.proofLabel}"`));
});

test("the test certificates have the pins both apps expect", () => {
  assert.equal(Object.keys(protocol.certificates).length, 2);
  for (const [name, pin] of Object.entries(protocol.certificates)) {
    const cert = new X509Certificate(readFileSync(new URL(`../../protocol/certificates/${name}`, import.meta.url)));
    assert.equal(pinOf(cert.raw), pin, name);
    assert.equal(createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64url"), pin, name);
  }
});

test("file, transfer and terminal limits", () => {
  assert.deepEqual({
    segmentMax: files.SEGMENT_MAX, depthMax: files.DEPTH_MAX, entriesMax: files.ENTRIES_MAX, maxReplyBytes: files.MAX_REPLY_BYTES,
    sessionsMax: files.SESSIONS_MAX, frameUp: files.FRAME_UP, frameDown: files.FRAME_DOWN,
  }, protocol.files);
  assert.deepEqual({
    protocol: transfer.TRANSFER_PROTOCOL, clipMaxBytes: transfer.CLIP_MAX_BYTES, fileMaxBytes: transfer.FILE_MAX_BYTES,
    chunkBytes: transfer.CHUNK_BYTES, windowBytes: transfer.WINDOW_BYTES, nameMax: transfer.NAME_MAX,
    frameUp: transfer.FRAME_UP, frameDown: transfer.FRAME_DOWN,
  }, protocol.transfer);
  const { hostCloseReasons, ...limits } = protocol.terminal;
  assert.deepEqual({
    protocol: terminal.TERMINAL_PROTOCOL, inputMaxBytes: terminal.INPUT_MAX_BYTES, inputBytesPerSecond: terminal.INPUT_BYTES_PER_SECOND,
    inputBurstBytes: terminal.INPUT_BURST_BYTES, outputChunkBytes: terminal.OUTPUT_CHUNK_BYTES,
    outputBytesPerSecond: terminal.OUTPUT_BYTES_PER_SECOND, idleMs: terminal.IDLE_MS, lifetimeMs: terminal.LIFETIME_MS,
    openMs: terminal.OPEN_MS, minCols: terminal.MIN_COLS, maxCols: terminal.MAX_COLS, minRows: terminal.MIN_ROWS, maxRows: terminal.MAX_ROWS,
  }, limits);
  for (const reason of hostCloseReasons) assert.ok(terminal.isCloseReason(reason), reason);
});

test("power, wake and engine statistics", () => {
  assert.deepEqual([...POWER_ACTIONS], protocol.power.actions);
  const { maxAdapters, maxMacs, ports, packetBytes, mac, packet } = protocol.wake;
  assert.deepEqual([wake.WAKE_MAX_ADAPTERS, wake.WAKE_MAX_MACS, [...wake.WAKE_PORTS], wake.MAGIC_PACKET_BYTES], [maxAdapters, maxMacs, ports, packetBytes]);
  assert.equal(Buffer.from(wake.magicPacket(mac)).toString("hex"), packet);
  assert.equal(ENGINE_STATS_MAX, protocol.engine.statsMaxBytes);
});

test("the permission prompt helper's messages", () => {
  const { relayTag, challenge, key, messages, maxPayloadBytes, maxFrameBytes } = protocol.uac;
  assert.equal(UAC_TAG.toString("ascii"), relayTag);
  assert.deepEqual([MAX_UAC_PAYLOAD, MAX_UAC_FRAME], [maxPayloadBytes, maxFrameBytes]);
  const uac = source("uac");
  assert.ok(uac.includes(`CHALLENGE = Buffer.from("${challenge}"), KEY = Buffer.from("${key}")`));
  const op = /const OP = \{([^}]+)\}/.exec(uac)![1]!;
  assert.deepEqual(Object.fromEntries([...op.matchAll(/(\w+): (\d+)/g)].map(m => [m[1], Number(m[2])])), messages);
  assert.ok(uac.includes("LOCK_NOTICE = 0x" + protocol.uac.lockNotice.toString(16)) && uac.includes(`LOCK_PING = ${protocol.uac.lockPing};`));
});

test("release names, tags and versions", () => {
  const r = protocol.releases;
  assert.equal(releases.PRODUCT, r.products.server.product);
  assert.equal(releases.INSTALLER, r.products.server.installer);
  assert.equal(releases.releaseTag("1.2.3"), `${r.tagPrefix}1.2.3`);
  assert.equal(releases.SIGNATURE_CONTEXT, r.signatureContext);
  assert.deepEqual([releases.RECORD_PREFIX, releases.RECORD_SUFFIX, releases.RECORD_MARK, releases.RECORD_MAX_BYTES], [r.recordPrefix, r.recordSuffix, r.recordMark, r.recordMaxBytes]);
  for (const v of r.versions) {
    assert.ok(releases.isCanonicalVersion(v), v);
    assert.equal(releases.versionOfTag(r.tagPrefix + v), v);
    assert.equal(releases.versionOfTag(v), null, `${v} without the prefix`);
  }
  for (const v of r.notVersions) assert.ok(!releases.isCanonicalVersion(v) && releases.versionOfTag(r.tagPrefix + v) === null, v);
});

const base = { schema: 1, product: "remote-server", channel: "stable", version: "1.2.3", commit: "a".repeat(40), engineCommit: "b".repeat(40),
  files: [{ name: "Remote-Server-Setup-x64.exe", size: 41, sha256: "c".repeat(64) }] };

test("release manifests record the bridge protocol, and only this app's are read", () => {
  writeFileSync(join(dir, "Remote-Server-Setup-x64.exe"), "installer");
  const built = buildManifest({ dir, version: "1.2.3", commit: "a".repeat(40), engineCommit: "b".repeat(40) });
  assert.equal(built.protocol, releases.BRIDGE_PROTOCOL);
  assert.equal(built.product, protocol.releases.products.server.product);
  assert.ok(!("dataSchema" in built), "only Remote Connect's manifest records its data schema");
  assert.ok(typeof releases.parseManifest(JSON.stringify(base)) !== "string", "manifests from before the field are read");
  const next = releases.parseManifest(JSON.stringify({ ...base, protocol: 2 }));
  assert.ok(typeof next !== "string" && next.protocol === 2);
  for (const bad of [0, -1, 1.5, "2", null]) assert.equal(typeof releases.parseManifest(JSON.stringify({ ...base, protocol: bad })), "string", String(bad));
  assert.equal(typeof releases.parseManifest(JSON.stringify({ ...base, product: protocol.releases.products.connect.product })), "string");
});
