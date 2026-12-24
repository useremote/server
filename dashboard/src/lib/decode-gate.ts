// Keeps the viewer's decoder from falling behind the stream. A delta frame can't be left out on its own, so a decoder
// slower than the stream would queue every frame and show the screen later and later. Past a tenth of a second the
// gate drops what arrives, asks the host for a keyframe and goes on from it. Pure, so Node tests can drive it.

/** How much stream may wait in the decoder. */
export const BACKLOG_MS = 100;
/** A burst this small is never a backlog, whatever the frame rate. */
export const BACKLOG_FRAMES = 8;
/** How often a keyframe is asked for while none comes. The dashboard passes on about one a second. */
const ASK_EVERY_MS = 250;

export class DecodeGate {
  /** Frames wait for a keyframe. */
  skipping = false;
  private askedAt = -Infinity;
  private ask: () => void;

  constructor(ask: () => void) { this.ask = ask; }

  /**
   * What to do with a frame that arrived while `queued` frames wait in the decoder: decode it, drop it, or drop the
   * queue and start from this one.
   */
  arrived(key: boolean, queued: number, fps: number, now: number): "decode" | "drop" | "restart" {
    const limit = Math.max(BACKLOG_FRAMES, Math.ceil((fps * BACKLOG_MS) / 1000));
    if (key) {
      const restart = this.skipping || queued > limit;
      this.skipping = false;
      return restart && queued > 0 ? "restart" : "decode";
    }
    if (!this.skipping && queued <= limit) return "decode";
    this.skipping = true;
    if (now - this.askedAt >= ASK_EVERY_MS) {
      this.askedAt = now;
      this.ask();
    }
    return "drop";
  }
}
