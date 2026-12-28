import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { FRAME_DOWN as FILE_DOWNLOAD, MAX_REPLY_BYTES } from "@remote/shared/files";
import { FRAME_DOWN as TRANSFER_DOWNLOAD, MAX_CONTROL_BYTES } from "@remote/shared/transfer";
import { readHostMessage, recordKind } from "./host-message.ts";
import { Close, connectedHost, hosts } from "./host-state.ts";

const dir = mkdtempSync(join(tmpdir(), "remote-host-link-"));
process.env.REMOTE_AUTH_FILE = join(dir, "auth.json");
after(() => rmSync(dir, { recursive: true, force: true }));
const { connectHost } = await import("./host-link.ts");

function padded(json: string, bytes: number) {
  return Buffer.from(json + " ".repeat(bytes - Buffer.byteLength(json)));
}

test("only the top-level operation raises the size limit", () => {
  for (const [op, limit] of [["health", 16384], ["terminal-output", 16384], ["transfer", MAX_CONTROL_BYTES], ["files", MAX_REPLY_BYTES]] as const) {
    const message = { msg: { text: '"op":"files"', nested: [{ op: "files" }] }, op };
    const text = JSON.stringify(message);
    assert.equal(readHostMessage(padded(text, limit + 1)), undefined);
    assert.deepEqual(readHostMessage(padded(text, limit)), message);
  }
  for (const text of ['{"msg":{"op":"files"}}', '{"op":"files","op":"health"}', '{"op":"files","op":null}', "ended abc"])
    assert.equal(readHostMessage(padded(text, 16385)), undefined);
});

test("plain commands cannot be issued as JSON and only short, prefixed UAC messages may be ignored", () => {
  const read = (s: string) => readHostMessage(Buffer.from(s));
  assert.deepEqual(read("unpair"), { op: "unpair" });
  assert.deepEqual(read("ended abc"), { op: "ended", id: "abc" });
  assert.equal(read('{"op":"unpair"}'), undefined);
  assert.equal(read('{"op":"ended","id":"abc"}'), undefined);
  assert.equal(read('{"op":"uac-link"'), "ignore");
  assert.equal(read('{"op":"uac-unknown"}'), "ignore");
  assert.equal(read('{"op":"health"'), undefined);
  assert.equal(read('{"up":true,"op":"uac-link"}'), undefined);
  assert.deepEqual(read('{"op":"uac-link","up":true}'.padEnd(200)), { op: "uac-link", up: true });
  assert.equal(read('{"op":"uac-link","up":true}'.padEnd(201)), undefined);
});

test("the reserved UAC prefix takes precedence over file and stream tags", () => {
  for (const type of [FILE_DOWNLOAD, TRANSFER_DOWNLOAD, 1]) {
    assert.equal(recordKind(Buffer.concat([Buffer.from("remote-uac-relay"), Buffer.from([type])])), "uac");
    const frame = Buffer.concat([Buffer.alloc(16), Buffer.from([type])]);
    assert.equal(recordKind(frame), type === FILE_DOWNLOAD ? "files" : type === TRANSFER_DOWNLOAD ? "transfer" : "stream");
  }
});

class Socket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  closed?: number;
  close(code: number) { this.closed = code; }
  message(text: string) { this.emit("message", Buffer.from(text), false); }
}

function connect(id: string) {
  const socket = new Socket(), events: string[] = [];
  const host = connectHost(id, socket as unknown as WebSocket, "credential", {
    uac: { lease: () => undefined, prompt() {}, closed() {}, lock() {}, ready() {} },
    requestKeyframe() {}, recheck: () => false, stop() {}, unpair: () => events.push("unpair"),
    presence: online => events.push(online ? "online" : "offline"),
    health: report => { events.push("health"); host.health = report; },
    frame: () => events.push("frame"), stream: message => events.push(message.op),
  });
  return { socket, host, events };
}

test("replacement retires the old connection even before its socket closes", () => {
  const first = connect("replace");
  const prefix = Buffer.alloc(16, 7);
  const frame = Buffer.concat([prefix, Buffer.from([1, 42])]);
  first.host.viewer = { prefix, until: Infinity } as NonNullable<typeof first.host.viewer>;
  first.socket.emit("message", frame, true);
  const second = connect("replace");
  first.socket.emit("message", frame, true);
  assert.equal(first.socket.closed, Close.replaced);
  first.socket.message("unpair");
  first.socket.message('{"op":"consent"}');
  first.socket.emit("close");
  assert.equal(hosts.get("replace"), second.host);
  assert.equal(connectedHost({ id: "replace", credentialHash: "credential" }), second.host);
  assert.equal(connectedHost({ id: "replace", credentialHash: "revoked" }), undefined);
  assert.deepEqual(first.events, ["online", "frame"]);
  second.socket.message('{"op":"consent"}');
  second.socket.readyState = WebSocket.CLOSING;
  second.socket.message("unpair");
  second.socket.emit("close");
  assert.equal(hosts.has("replace"), false);
  // The computer was online all along, so the second connection announces nothing until it goes.
  assert.deepEqual(second.events, ["consent", "offline"]);
});

test("one validated report updates all features without exposing their private fields", t => {
  const { socket, host, events } = connect("health");
  const health = { op: "health", enabled: true, uptime: 1, monitors: [], terminal: true, power: ["sleep", "unknown"],
    wake: { relay: true, adapters: null }, files: { read: true, write: false, restricted: true } };
  const parse = t.mock.method(JSON, "parse");
  socket.message(JSON.stringify(health));
  assert.equal(parse.mock.callCount(), 1);
  parse.mock.restore();
  assert.deepEqual(events, ["online", "health"]);
  assert.deepEqual(host.power.actions, ["sleep"]);
  assert.equal(host.wake.relay, true);
  assert.equal(host.files.read, true);
  assert.equal(host.terminalAvailable, true);
  assert.equal(host.health?.restrictedFiles, true);
  assert.ok(host.health && !("wake" in host.health) && !("power" in host.health));
  socket.message(JSON.stringify({ ...health, uptime: -1, power: ["restart"], terminal: false }));
  assert.equal(socket.closed, Close.denied);
  assert.deepEqual(events, ["online", "health"]);
  assert.deepEqual(host.power.actions, ["sleep"]);
  assert.equal(host.terminalAvailable, true);
  socket.emit("close");
});
