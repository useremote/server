import assert from "node:assert/strict";
import { test } from "node:test";
import { controllerBacklog, keyframeRequests, viewerDelivery } from "./viewer-delivery.ts";

const WATCHER_BEHIND = 4 * 1024 * 1024;

function viewer(bitrate?: () => number, request = () => {}) {
  const sent: Buffer[] = [];
  let requests = 0, closed = false, written: (() => void) | undefined;
  const socket = {
    readyState: 1, bufferedAmount: 0,
    send(record: Buffer, done?: () => void) {
      sent.push(record);
      if (done) written = done;
    },
  };
  const delivery = viewerDelivery(socket, bitrate, () => { requests++; request(); }, () => { closed = true; });
  return {
    delivery, sent, get closed() { return closed; }, written: () => written!(),
    frame(type: number, backlog: number, size = 1) {
      socket.bufferedAmount = backlog;
      const before = sent.length, asked = requests;
      delivery.send(Buffer.alloc(size, type));
      return { send: sent.length > before, wantsKeyframe: requests > asked };
    },
  };
}

test("a watcher starts at a keyframe, and one that falls behind skips to the next", () => {
  const w = viewer();
  w.delivery.keyframe();
  assert.deepEqual(w.frame(2, 0), { send: false, wantsKeyframe: true }, "a delta is useless to a joiner");
  assert.deepEqual(w.frame(3, 0), { send: false, wantsKeyframe: false }, "no sound before the picture");
  assert.deepEqual(w.frame(1, 0), { send: true, wantsKeyframe: false });
  assert.deepEqual(w.frame(2, WATCHER_BEHIND), { send: true, wantsKeyframe: false });
  assert.deepEqual(w.frame(2, WATCHER_BEHIND + 1), { send: false, wantsKeyframe: false }, "a slow link skips and asks for nothing yet");
  assert.deepEqual(w.frame(1, WATCHER_BEHIND), { send: false, wantsKeyframe: false }, "not even a keyframe while the backlog drains");
  assert.deepEqual(w.frame(2, 0), { send: false, wantsKeyframe: true }, "caught up: a keyframe is wanted");
  assert.deepEqual(w.frame(1, 0), { send: true, wantsKeyframe: false });
});

test("a controller skips after a quarter second of queued video plus one queued keyframe", () => {
  const limit = controllerBacklog(24_000);
  assert.equal(limit, 750_000);
  assert.equal(controllerBacklog(1_000), 512 * 1024);
  const controller = viewer(() => 24_000);
  controller.frame(1, 0, 2_000_000);
  assert.deepEqual(controller.frame(2, 2_000_000 + limit), { send: true, wantsKeyframe: false });
  assert.deepEqual(controller.frame(2, 2_000_000 + limit + 1), { send: false, wantsKeyframe: false });
  controller.written();
  assert.deepEqual(controller.frame(1, limit), { send: false, wantsKeyframe: false });
  assert.deepEqual(controller.frame(2, 0), { send: false, wantsKeyframe: true });
  assert.deepEqual(controller.frame(1, 0), { send: true, wantsKeyframe: false });
  assert.deepEqual(controller.frame(2, 0), { send: true, wantsKeyframe: false });
});

test("keyframe requests are paced across viewers until the host can answer again", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let requests = 0;
  const request = keyframeRequests(() => { requests++; });
  const a = viewer(undefined, request), b = viewer(undefined, request);
  a.delivery.keyframe();
  b.delivery.keyframe();
  for (let i = 0; i < 60; i++) a.frame(2, 0);
  assert.equal(requests, 1);
  t.mock.timers.tick(1000);
  b.frame(2, 0);
  assert.equal(requests, 1, "Remote Connect would drop it");
  t.mock.timers.tick(100);
  a.frame(2, 0);
  assert.equal(requests, 2);
});

test("only a slow watcher closes, and only for a record it would send", () => {
  const slow = viewer(), fast = viewer(), holder = viewer(() => 24_000);
  const limit = 8 * 1024 * 1024;
  slow.frame(2, limit + 1);
  slow.frame(3, limit + 1);
  assert.equal(fast.frame(2, 0).send, true);
  assert.equal(slow.closed, false);
  slow.frame(1, 0);
  assert.equal(slow.frame(3, limit).send, true);
  for (const v of [slow, holder]) assert.equal(v.frame(3, limit + 1).send, false);
  assert.equal(slow.closed, true);
  assert.equal(holder.closed, false);
  assert.equal(fast.frame(2, 0).send, true);
  assert.equal(fast.closed, false);
});

test("the holder keeps audio while recovering and loses headroom when the write completes", () => {
  const v = viewer(() => 1000);
  v.frame(1, 0, 2_000_000);
  v.written();
  assert.equal(v.frame(2, 600_000).send, false);
  assert.equal(v.frame(3, 0).send, true);
});
