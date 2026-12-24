// Measurements of one open stream, taken in the browser. Pure: no DOM, so Node tests can drive it.
// The browser measures its own pipeline and dashboard round trip. The dashboard can also report
// its most recent host round trip. Host capture, encode and display timings stay unmeasured.

/** One second of measurements, plus totals since the stream started. */
export interface TelemetrySample {
  /** Video frames that arrived from the network in the window, per second. */
  receivedFps: number;
  /** Frames drawn on screen, per second. */
  shownFps: number;
  /** Frames decoded but replaced by a newer one before they could be drawn, in the window. */
  droppedFrames: number;
  /** Presentation drops per second, even if browser timers delayed this sample. */
  droppedFps: number;
  /** Share of decoded frames dropped in the window, 0 to 100. */
  dropPct: number;
  /** Frames dropped since the stream started. */
  droppedTotal: number;
  /** Received video bitrate in kbps. */
  receivedKbps: number;
  /** Round trip from this browser to the dashboard over the stream's own socket. */
  rttMs?: number;
  /** Latest dashboard-to-host round trip, when reported by the dashboard. */
  hostRttMs?: number;
  /** Lowest round trip of the last two to four minutes: the path without queueing (BASE_WINDOW_MS). */
  rttBaseMs?: number;
  /** Round trip above the lowest, an estimate of additional delay along the dashboard path. */
  queueDelayMs?: number;
  /** A ping has waited longer than the stall limit without an answer. */
  pingStalled: boolean;
  /** Median time from handing a frame to the decoder to receiving the picture. */
  decodeMs?: number;
  /** Median time to draw a decoded picture. */
  renderMs?: number;
  /** Most frames waiting in the decoder at once during the window. */
  decodeQueue: number;
  /** Mean deviation of frame arrival gaps from their median, while frames flow. */
  jitterMs?: number;
}

const RING = 256;
const STALL_MS = 2000;
/**
 * How long the lowest round trip stands for the path. A path that gets slower for good (another network, a roaming
 * laptop) otherwise reads as queueing for the rest of the stream, and adaptation lowers it to the bottom and keeps it
 * there. Two minutes is long enough that ordinary congestion, which adaptation answers within seconds, never raises it.
 */
export const BASE_WINDOW_MS = 120_000;

/** Median of the first `n` values of `a`, sorted in place. */
function median(a: Float64Array, n: number): number | undefined {
  if (n === 0) return undefined;
  const s = a.subarray(0, n).sort();
  return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

const round = (n: number | undefined, digits = 0) => (n === undefined ? undefined : +n.toFixed(digits));

export class StreamMeter {
  private start: number;
  private received = 0;
  private shown = 0;
  private dropped = 0;
  private droppedTotal = 0;
  private bytes = 0;
  private queue = 0;
  private lastArrival = -1;
  private gaps = new Float64Array(RING);
  private gapCount = 0;
  private decodes = new Float64Array(RING);
  private decodeCount = 0;
  private renders = new Float64Array(RING);
  private renderCount = 0;
  private hostRtt?: number;
  private rtt?: number;
  private rttBase?: number;
  /** The lowest round trip of the window that started at `windowStart`, which replaces the base when it ends. */
  private windowMin?: number;
  private windowStart: number;
  private pingAt?: number;

  constructor(now: number, rttBase?: number) {
    this.start = now;
    this.windowStart = now;
    this.rttBase = rttBase;
  }

  /** A video frame arrived with `bytes` of payload. `queued` is the decoder's queue after it. */
  arrived(bytes: number, at: number, queued: number) {
    this.received++;
    this.bytes += bytes;
    if (queued > this.queue) this.queue = queued;
    // Gaps over half a second are a still desktop, not jitter: the host sends only changes.
    if (this.lastArrival >= 0 && at - this.lastArrival < 500 && this.gapCount < RING) this.gaps[this.gapCount++] = at - this.lastArrival;
    this.lastArrival = at;
  }

  decoded(ms: number) {
    if (this.decodeCount < RING && ms >= 0) this.decodes[this.decodeCount++] = ms;
  }

  rendered(ms: number) {
    this.shown++;
    if (this.renderCount < RING && ms >= 0) this.renders[this.renderCount++] = ms;
  }

  drop() {
    this.dropped++;
    this.droppedTotal++;
  }

  /** Whether a new ping may go out now. Returns true and starts timing it. */
  ping(now: number) {
    if (this.pingAt !== undefined) return false;
    this.pingAt = now;
    return true;
  }

  pong(now: number, hostRtt?: unknown) {
    if (this.pingAt === undefined) return;
    this.hostRtt = typeof hostRtt === 'number' && Number.isFinite(hostRtt) && hostRtt >= 0 ? hostRtt : undefined;
    this.rtt = now - this.pingAt;
    this.windowMin = Math.min(this.windowMin ?? this.rtt, this.rtt);
    if (now - this.windowStart >= BASE_WINDOW_MS) {
      this.rttBase = this.windowMin;
      this.windowMin = undefined;
      this.windowStart = now;
    } else this.rttBase = this.rttBase === undefined ? this.rtt : Math.min(this.rttBase, this.rtt);
    this.pingAt = undefined;
  }

  /** Close the window that started at the last sample and begin a new one. */
  sample(now: number): TelemetrySample {
    const seconds = Math.max(0.001, (now - this.start) / 1000);
    const stalled = this.pingAt !== undefined && now - this.pingAt > STALL_MS;
    // A stalled ping counts as at least its waiting time, so queueing shows while it lasts.
    const rtt = stalled ? Math.max(this.rtt ?? 0, now - this.pingAt!) : this.rtt;
    const gapMedian = median(this.gaps, this.gapCount);
    let jitter: number | undefined;
    if (gapMedian !== undefined && this.gapCount >= 4) {
      let sum = 0;
      for (let i = 0; i < this.gapCount; i++) sum += Math.abs(this.gaps[i] - gapMedian);
      jitter = sum / this.gapCount;
    }
    const decodedFrames = this.shown + this.dropped;
    const out: TelemetrySample = {
      receivedFps: Math.round(this.received / seconds),
      shownFps: Math.round(this.shown / seconds),
      droppedFrames: this.dropped,
      droppedFps: Math.round(this.dropped / seconds),
      dropPct: decodedFrames ? Math.round((100 * this.dropped) / decodedFrames) : 0,
      droppedTotal: this.droppedTotal,
      receivedKbps: Math.round((this.bytes * 8) / seconds / 1000),
      rttMs: round(rtt),
      hostRttMs: stalled ? undefined : this.hostRtt,
      rttBaseMs: round(this.rttBase),
      queueDelayMs: rtt !== undefined && this.rttBase !== undefined ? Math.max(0, Math.round(rtt - this.rttBase)) : undefined,
      pingStalled: stalled,
      decodeMs: round(median(this.decodes, this.decodeCount), 1),
      renderMs: round(median(this.renders, this.renderCount), 1),
      decodeQueue: this.queue,
      jitterMs: round(jitter, 1),
    };
    this.start = now;
    this.received = this.shown = this.dropped = this.bytes = this.queue = 0;
    this.gapCount = this.decodeCount = this.renderCount = 0;
    return out;
  }
}
