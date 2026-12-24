import { WebSocket } from "ws";

type Socket = { readonly bufferedAmount: number; readonly readyState: number; send(record: Buffer, done?: () => void): void };

/** Past this much unsent video a watcher skips ahead: its frames wait for a keyframe once it has caught up. */
const WATCHER_BEHIND = 4 * 1024 * 1024;
const WATCHER_CAUGHT_UP = 256 * 1024;
/** Keep about a quarter second of video queued, with headroom for low-bitrate frame bursts. */
export const controllerBacklog = (kbps: number) => Math.max(512 * 1024, Math.ceil(kbps * 1000 / 8 / 4));
/** Remote Connect passes on one keyframe request a second, so a request sent sooner would be lost. */
const KEYFRAME_EVERY_MS = 1100;

const MAX_BACKLOG = 8 * 1024 * 1024;

/** All viewers of one host share its request interval, even across stream restarts. */
export function keyframeRequests(send: () => void) {
  let asked: number | undefined;
  return () => {
    const now = Date.now();
    if (asked !== undefined && now - asked < KEYFRAME_EVERY_MS) return;
    asked = now;
    send();
  };
}

/** Only the stream holder has a bitrate ceiling here, even when holding the stream in View mode. */
export function viewerDelivery(socket: Socket, bitrate: (() => number) | undefined, request: () => void, tooSlow: () => void) {
  let skipping = false;
  let queuedKeyframe = 0;
  return {
    keyframe() {
      if (!bitrate) skipping = true;
      request();
    },
    send(record: Buffer) {
      if (socket.readyState !== WebSocket.OPEN) return;
      const backlog = socket.bufferedAmount;
      const type = record[0];
      if (type === 1 || type === 2) {
        const limit = bitrate ? controllerBacklog(bitrate()) : WATCHER_BEHIND;
        if (backlog > limit + queuedKeyframe) skipping = true;
        if (skipping) {
          if (backlog > WATCHER_CAUGHT_UP) return;
          // The engine sends no periodic keyframes. Retry while waiting for one.
          if (type !== 1) return request();
          skipping = false;
        }
        // One outstanding keyframe must not immediately put the holder back into recovery.
        if (bitrate && type === 1 && !queuedKeyframe) {
          queuedKeyframe = record.length;
          return socket.send(record, () => { queuedKeyframe = 0; });
        }
      } else {
        if (!bitrate && skipping) return;
        if (backlog > MAX_BACKLOG) {
          if (!bitrate) tooSlow();
          return;
        }
      }
      socket.send(record);
    },
  };
}
