// The transfer relay in isolation: fake sockets, no host, no clipboard and no files.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { CHUNK_BYTES, CLIP_MAX_BYTES, FILE_MAX_BYTES, FRAME_DOWN, FRAME_UP, WINDOW_BYTES, parseMessage, safeName, utf8Length, validClip, xidBytes } from "@remote/shared/transfer";
import { readHostMessage, recordKind } from "./host-message.ts";
import { hostTransfer, hostTransferFrame, openRelay, transferBacklog, viewerTransfer, type Allowed } from "./transfer.ts";

class Fake extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: (string | Buffer)[] = [];
  /** Set to hold write callbacks, as a congested socket would. */
  held?: (() => void)[];
  send(data: string | Buffer, done?: () => void) {
    this.sent.push(data);
    if (this.held) this.held.push(() => done?.()); else done?.();
  }
  json() { return this.sent.filter((s): s is string => typeof s === "string").map(s => JSON.parse(s)); }
  last() { return this.json().at(-1); }
}

const ID = "ab".repeat(16);
const XID = "0123456789abcdef";
const ALL = { clipboardIn: true, clipboardOut: true, filesIn: true, filesOut: true };

function setup(allowed: Allowed = { clipboard: true, files: true }) {
  const viewer = new Fake(), host = new Fake(), session = { id: ID }, logs: string[] = [];
  let caps: Allowed = allowed;
  const relay = openRelay(session, { id: ID, viewer: viewer as unknown as WebSocket, host: host as unknown as WebSocket, allowed: () => caps, log: t => logs.push(t) });
  const fromViewer = (msg: unknown) => viewerTransfer(session, Buffer.from(JSON.stringify({ transfer: msg })), false);
  const fromHost = (msg: unknown) => hostTransfer(session, { id: ID, msg });
  const hello = (abilities = ALL) => fromHost({ t: "hello", v: 1, ...abilities });
  return { viewer, host, session, logs, relay, fromViewer, fromHost, hello, setCaps: (c: Allowed) => { caps = c; } };
}
const upFrame = (bytes: number, xid = XID) => Buffer.concat([Buffer.from([FRAME_UP]), Buffer.from(xidBytes(xid)), Buffer.alloc(bytes, 7)]);
const downFrame = (bytes: number, xid = XID) => Buffer.concat([Buffer.from([FRAME_DOWN]), Buffer.from(xidBytes(xid)), Buffer.alloc(bytes, 9)]);

test("input lines are not transfer frames, and every binary viewer frame is", () => {
  const { session } = setup();
  assert.equal(viewerTransfer(session, Buffer.from("move 1 2"), false), undefined);
  assert.equal(viewerTransfer(session, Buffer.from('{"other":1}'), false), undefined);
  assert.equal(viewerTransfer(session, Buffer.from([1, 2, 3]), true), "invalid");
  assert.equal(viewerTransfer({}, Buffer.from([1, 2, 3]), true), "invalid", "a session without a relay rejects binary input too");
});

test("nothing is offered until the host says what it allows, and both ends must allow it", () => {
  const { viewer, host, fromViewer, hello, setCaps, relay } = setup({ clipboard: true, files: false });
  assert.equal(fromViewer({ t: "clip-put", text: "hi" }), "ok");
  assert.deepEqual(viewer.last(), { transfer: { t: "error", reason: "disabled" } }, "host has not opted in");
  assert.equal(host.sent.length, 0);
  hello({ clipboardIn: true, clipboardOut: false, filesIn: true, filesOut: true });
  assert.deepEqual(viewer.json().find(m => m.transfer.t === "hello").transfer, { t: "hello", v: 1, clipboardIn: true, clipboardOut: false, filesIn: false, filesOut: false });
  fromViewer({ t: "clip-get" });
  assert.deepEqual(viewer.last(), { transfer: { t: "error", reason: "disabled" } });
  fromViewer({ t: "offer", xid: XID, name: "a.txt", size: 3 });
  assert.deepEqual(viewer.last(), { transfer: { t: "error", reason: "denied", xid: XID } }, "the session has no file permission");
  assert.equal(host.sent.length, 0);
  setCaps(undefined);
  relay.tick();
  assert.deepEqual(viewer.last().transfer, { t: "hello", v: 1, clipboardIn: false, clipboardOut: false, filesIn: false, filesOut: false });
  fromViewer({ t: "clip-put", text: "hi" });
  assert.deepEqual(viewer.last(), { transfer: { t: "error", reason: "unavailable" } }, "a pending or ended session can do nothing");
});

test("clipboard text goes to the host and comes back only when asked", () => {
  const { viewer, host, fromViewer, fromHost, hello, logs } = setup();
  hello();
  fromViewer({ t: "clip-put", text: "hello\r\nworld" });
  assert.deepEqual(JSON.parse(host.sent.at(-1) as string), { op: "transfer", id: ID, msg: { t: "clip-put", text: "hello\r\nworld" } });
  fromHost({ t: "clip-done" });
  assert.deepEqual(viewer.last(), { transfer: { t: "clip-done" } });
  const before = viewer.sent.length;
  fromHost({ t: "clip", text: "unsolicited" });
  assert.equal(viewer.sent.length, before, "the host cannot push its clipboard");
  fromViewer({ t: "clip-get" });
  fromHost({ t: "clip", text: "copied" });
  assert.deepEqual(viewer.last(), { transfer: { t: "clip", text: "copied" } });
  assert.deepEqual(logs, ["Clipboard text sent to computer", "Clipboard text copied from computer"]);
  assert.ok(!logs.some(l => l.includes("hello") || l.includes("copied") && !l.startsWith("Clipboard")), "contents never reach the journal");
});

test("clipboard size, NUL and rate are bounded", () => {
  const { viewer, fromViewer, fromHost, hello } = setup();
  hello();
  assert.equal(fromViewer({ t: "clip-put", text: "x".repeat(CLIP_MAX_BYTES + 1) }), "invalid");
  assert.equal(fromViewer({ t: "clip-put", text: "a\u0000b" }), "invalid");
  assert.equal(fromViewer({ t: "clip-put", text: "é".repeat(CLIP_MAX_BYTES / 2) }), "ok");
  fromHost({ t: "clip-done" });
  for (let i = 0; i < 19; i++) { fromViewer({ t: "clip-put", text: "x" }); fromHost({ t: "clip-done" }); }
  fromViewer({ t: "clip-put", text: "x" });
  assert.deepEqual(viewer.last(), { transfer: { t: "error", reason: "rate" } });
  assert.equal(fromViewer({ t: "clip", text: "x" }), "invalid", "viewers cannot send host messages");
  assert.equal(fromViewer({ t: "nope" }), "invalid");
});

test("a file goes up in bounded chunks within the window, and the journal records it", () => {
  const { viewer, host, session, fromViewer, fromHost, hello, logs } = setup();
  hello();
  const size = CHUNK_BYTES * 2 + 5;
  fromViewer({ t: "offer", xid: XID, name: "..\\..\\report.pdf", size });
  assert.deepEqual(JSON.parse(host.sent.at(-1) as string).msg, { t: "offer", xid: XID, name: "report.pdf", size }, "folders are stripped");
  assert.equal(viewerTransfer(session, upFrame(10), true), "ok");
  assert.equal(host.sent.filter(Buffer.isBuffer).length, 0, "no bytes before the host accepts");
  fromHost({ t: "accept", xid: XID });
  assert.deepEqual(viewer.last(), { transfer: { t: "accept", xid: XID } });
  assert.equal(viewerTransfer(session, upFrame(CHUNK_BYTES + 1), true), "invalid", "oversized chunk");
  viewerTransfer(session, upFrame(CHUNK_BYTES), true);
  viewerTransfer(session, upFrame(CHUNK_BYTES), true);
  viewerTransfer(session, upFrame(5, "ffffffffffffffff"), true);
  const frames = host.sent.filter(Buffer.isBuffer);
  assert.equal(frames.length, 2, "a stray transfer id is dropped");
  assert.equal(frames[0]!.subarray(0, 16).toString("hex"), ID);
  assert.equal(frames[0]![16], FRAME_UP);
  fromViewer({ t: "done", xid: XID });
  assert.notEqual(host.json().at(-1).msg.t, "done", "done before every byte arrived is ignored");
  viewerTransfer(session, upFrame(5), true);
  fromHost({ t: "ack", xid: XID, bytes: size });
  fromViewer({ t: "done", xid: XID });
  assert.equal(JSON.parse(host.sent.at(-1) as string).msg.t, "done");
  fromHost({ t: "complete", xid: XID, name: "report (1).pdf" });
  assert.deepEqual(viewer.last(), { transfer: { t: "complete", xid: XID, name: "report (1).pdf" } });
  assert.deepEqual(logs, ["File sent to computer: report.pdf saved as report (1).pdf (64 KB)"]);
});

test("too much in flight, too large or a second transfer is refused", () => {
  const { viewer, host, session, fromViewer, fromHost, hello } = setup();
  hello();
  assert.equal(fromViewer({ t: "offer", xid: XID, name: "big.bin", size: FILE_MAX_BYTES + 1 }), "invalid");
  fromViewer({ t: "offer", xid: XID, name: "big.bin", size: FILE_MAX_BYTES });
  fromViewer({ t: "offer", xid: "1111111111111111", name: "b.bin", size: 1 });
  assert.deepEqual(viewer.last(), { transfer: { t: "reject", xid: "1111111111111111", reason: "busy" } });
  fromHost({ t: "accept", xid: XID });
  for (let sent = 0; sent < WINDOW_BYTES; sent += CHUNK_BYTES) viewerTransfer(session, upFrame(CHUNK_BYTES), true);
  viewerTransfer(session, upFrame(CHUNK_BYTES), true);
  assert.deepEqual(viewer.last(), { transfer: { t: "cancel", xid: XID, reason: "failed" } });
  assert.deepEqual(JSON.parse(host.sent.at(-1) as string).msg, { t: "cancel", xid: XID, reason: "failed" });
});

test("a host file needs the viewer's consent, and losing the permission cancels it", () => {
  const { viewer, host, session, fromViewer, fromHost, hello, setCaps, relay, logs } = setup();
  hello();
  fromHost({ t: "offer", xid: XID, name: "notes.txt", size: 20 });
  assert.deepEqual(viewer.last(), { transfer: { t: "offer", xid: XID, name: "notes.txt", size: 20 } });
  hostTransferFrame(session, downFrame(10));
  assert.equal(viewer.sent.filter(Buffer.isBuffer).length, 0, "nothing before the viewer accepts");
  fromViewer({ t: "accept", xid: XID });
  assert.equal(JSON.parse(host.sent.at(-1) as string).msg.t, "accept");
  hostTransferFrame(session, downFrame(10));
  assert.equal(viewer.sent.filter(Buffer.isBuffer).length, 1);
  assert.equal(recordKind(Buffer.concat([Buffer.from(ID, "hex"), Buffer.from([3, 1, 2])])) === "transfer", false, "audio and video frames pass through as before");
  setCaps({ clipboard: true, files: false });
  relay.tick();
  assert.deepEqual(viewer.json().filter(m => m.transfer?.t === "cancel").at(-1), { transfer: { t: "cancel", xid: XID, reason: "denied" } });
  assert.deepEqual(JSON.parse(host.sent.at(-1) as string).msg, { t: "cancel", xid: XID, reason: "denied" });
  assert.deepEqual(logs, []);
});

test("offers and stalled transfers time out", () => {
  const { viewer, fromViewer, hello, relay } = setup();
  hello();
  fromViewer({ t: "offer", xid: XID, name: "a.txt", size: 1 });
  relay.tick(Date.now() + 61_000);
  assert.deepEqual(viewer.last(), { transfer: { t: "cancel", xid: XID, reason: "timeout" } });
  fromViewer({ t: "clip-get" });
  relay.tick(Date.now() + 11_000);
  assert.deepEqual(viewer.last(), { transfer: { t: "error", reason: "timeout" } });
});

test("host messages for another session, or malformed ones, are dropped", () => {
  const { viewer, session, hello } = setup();
  hello();
  const receive = (data: Buffer) => {
    const message = readHostMessage(data);
    if (!message || message === "ignore" || message.op !== "transfer") return false;
    hostTransfer(session, message);
    return true;
  };
  const before = viewer.sent.length;
  assert.equal(receive(Buffer.from(JSON.stringify({ op: "transfer", id: "cd".repeat(16), msg: { t: "clip", text: "x" } }))), true);
  assert.equal(receive(Buffer.from(JSON.stringify({ op: "transfer", id: ID, msg: { t: "offer", xid: "zz", name: "a", size: 1 } }))), true);
  assert.equal(receive(Buffer.from('{"op":"health"}')), false);
  assert.equal(viewer.sent.length, before);
});

test("names are safe on Windows and messages keep only known fields", () => {
  assert.equal(safeName("C:\\Users\\x\\a<b>.txt"), "a_b_.txt");
  assert.equal(safeName("con.txt"), "_con.txt");
  assert.equal(safeName("a.lnk.\u00a0"), "a.lnk");
  assert.equal(safeName("desktop.ini.\u3000"), "desktop.ini");
  assert.equal(safeName("\ufefffile.txt"), "file.txt");
  assert.ok(!safeName("x".repeat(115) + ".lnk." + "y".repeat(20)).endsWith("."), "shortening never leaves a trailing dot");
  assert.equal(safeName("CON .txt"), "_CON .txt");
  assert.equal(safeName("com\u00b9.log"), "_com\u00b9.log");
  assert.equal(safeName("CONOUT$"), "_CONOUT$");
  assert.equal(safeName("console.txt"), "console.txt");
  assert.equal(safeName("com10.txt"), "com10.txt");
  assert.equal(safeName("  .. "), "");
  assert.equal(safeName("evil\u202Etxt.exe"), "evil_txt.exe");
  assert.equal(safeName("a".repeat(300) + ".pdf").length, 120);
  assert.ok(safeName("a".repeat(300) + ".pdf").endsWith(".pdf"));
  assert.deepEqual(parseMessage({ t: "hello", v: 1, clipboardIn: "yes", filesIn: true, extra: 1 }), { t: "hello", v: 1, clipboardIn: false, clipboardOut: false, filesIn: true, filesOut: false });
  assert.equal(utf8Length("a\u00e9\u4e2d\ud83d\ude00"), 1 + 2 + 3 + 4);
  assert.equal(validClip(5), false);
});

test("transfer frames wait for the previous one to leave, so input never queues behind a file", () => {
  const { host, session, fromViewer, fromHost, hello } = setup();
  hello();
  fromViewer({ t: "offer", xid: XID, name: "a.bin", size: CHUNK_BYTES * 3 });
  fromHost({ t: "accept", xid: XID });
  host.held = [];
  const before = host.sent.length;
  for (let i = 0; i < 3; i++) viewerTransfer(session, upFrame(CHUNK_BYTES), true);
  assert.equal(host.sent.length, before + 1, "one frame at a time");
  assert.equal(transferBacklog(session), CHUNK_BYTES + 25, "only the frame the socket holds");
  for (let i = 0; i < 2; i++) host.held.shift()!();
  assert.equal(host.sent.length, before + 3);
  host.held.shift()!();
  assert.equal(transferBacklog(session), 0);
});

test("closing either end detaches both listeners, even with a long-lived host", () => {
  for (const end of ["viewer", "host"] as const) {
    const pair = setup();
    pair[end].emit("close");
    assert.equal(pair.host.listenerCount("close"), 0);
    assert.equal(pair.viewer.listenerCount("close"), 0);
  }
});

test("a stalled socket cannot drain queued file data after permission expires", () => {
  const { host, session, fromViewer, fromHost, hello, setCaps } = setup();
  hello();
  fromViewer({ t: "offer", xid: XID, name: "a.bin", size: CHUNK_BYTES * 3 });
  fromHost({ t: "accept", xid: XID });
  host.held = [];
  for (let i = 0; i < 3; i++) viewerTransfer(session, upFrame(CHUNK_BYTES), true);
  const before = host.sent.length;
  setCaps({ clipboard: true, files: false });
  host.held.shift()!();
  assert.equal(transferBacklog(session), 0);
  assert.equal(host.sent.length, before);
});
