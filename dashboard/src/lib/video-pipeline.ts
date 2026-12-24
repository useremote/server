// Decodes a stream's video and draws it. It runs on the page or in a worker (video-worker.ts): Firefox can't draw
// 1080p at 143 fps on the page, and its decoder then falls further behind with every frame. In a worker it keeps up.

import { DecodeGate } from "./decode-gate.ts";

export interface PipelineEvents {
  /** A frame was decoded, `ms` after it arrived. `queued` frames still wait. */
  decoded(width: number, height: number, ms: number, queued: number): void;
  /** A frame is on the canvas, which took `ms`. */
  drawn(ms: number): void;
  /** A frame was left out. */
  dropped(queued: number): void;
  /** The decoder fell behind and goes on from the next keyframe. */
  wantsKeyframe(): void;
  failed(what: "decode" | "draw"): void;
}

export interface VideoPipeline {
  /** Set before the first frame. */
  events?: PipelineEvents;
  /** Frames that waited in the decoder when last heard. */
  readonly queued: number;
  /** The canvas scales the picture itself, to the size given to `resize`. */
  readonly gpu: boolean;
  configure(config: VideoDecoderConfig, yuv444: boolean): void;
  /** `record` is a frame as the dashboard sends it: a type byte, then the bitstream. It may be handed to a worker. */
  decode(record: ArrayBuffer, key: boolean, timestamp: number, fps: number): void;
  resize(width: number, height: number): void;
  setAlgorithm(algorithm: string): void;
  /** Decodes no more. The last picture stays on the canvas until `dispose`. */
  stop(): void;
  dispose(): void;
}

export interface PipelineOptions { algorithm: string; videoCodec: string }

/** Decodes and draws on the thread it is made on. */
export class LocalPipeline implements VideoPipeline {
  events?: PipelineEvents;
  private canvas: HTMLCanvasElement | OffscreenCanvas;
  private renderer?: Renderer;
  private ctx?: CanvasRenderingContext2D;
  private decoder: VideoDecoder;
  private config?: VideoDecoderConfig;
  private configured = false;
  private yuv444 = false;
  private algorithm = "";
  private stopped = false;
  /** Added to this thread's clock to read the page's, which stamps the frames. */
  private clockOffset: number;
  private gate = new DecodeGate(() => this.events?.wantsKeyframe());
  // The newest decoded frame wins. One that arrives while the GPU draws replaces the one waiting, so the screen never
  // falls behind the stream.
  private drawing = false;
  private waiting?: VideoFrame;
  private drawStartedAt = 0;
  private drew = false;

  /** With a renderer, the GPU draws. Without one, a plain 2D canvas does. */
  constructor(canvas: HTMLCanvasElement | OffscreenCanvas, renderer?: Renderer, clockOffset = 0) {
    this.canvas = canvas;
    this.renderer = renderer;
    this.clockOffset = clockOffset;
    if (renderer) renderer.afterDraw = () => {
      this.drew = true;
      if (!this.stopped) this.events?.drawn(performance.now() - this.drawStartedAt);
    };
    else this.ctx = (canvas as HTMLCanvasElement).getContext("2d", { alpha: false, desynchronized: true })!;
    this.decoder = new VideoDecoder({
      error: () => this.fail("decode"),
      output: frame => {
        if (this.stopped) { frame.close(); return; }
        this.events?.decoded(frame.displayWidth, frame.displayHeight, performance.now() + this.clockOffset - frame.timestamp / 1000, this.queued);
        this.present(frame);
      },
    });
  }

  get gpu() { return !!this.renderer; }
  get queued() { return this.decoder.decodeQueueSize; }

  configure(config: VideoDecoderConfig, yuv444: boolean) {
    if (this.stopped) return;
    if (yuv444 !== this.yuv444) this.renderer?.setMwsrOverrides?.(yuv444 ? { CHROMA444: 1 } : null);
    this.yuv444 = yuv444;
    this.config = config;
    this.waiting?.close();
    this.waiting = undefined;
    this.restart();
  }

  decode(record: ArrayBuffer, key: boolean, timestamp: number, fps: number) {
    if (this.stopped || !this.config) return;
    try {
      const step = this.gate.arrived(key, this.queued, fps, performance.now());
      if (step === "drop") return this.events?.dropped(this.queued);
      // The frames still waiting are older than this keyframe: nobody needs them.
      if (step === "restart") this.restart();
      if (this.stopped) return;
      this.decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: new Uint8Array(record, 1) }));
    } catch { this.fail("decode"); }
  }

  resize(width: number, height: number) { this.renderer?.setOutputSize(width, height); }

  setAlgorithm(algorithm: string) {
    if (algorithm !== this.algorithm) this.renderer?.setAlgo(this.algorithm = algorithm);
  }

  stop() {
    this.stopped = true;
    if (this.decoder.state !== "closed") this.decoder.close();
    this.waiting?.close();
    this.waiting = undefined;
  }

  dispose() {
    this.stop();
    this.renderer?.dispose();
  }

  private restart() {
    try {
      if (this.configured) this.decoder.reset();
      this.decoder.configure(this.config!);
      this.configured = true;
    } catch { this.fail("decode"); }
  }

  private fail(what: "decode" | "draw") {
    if (!this.stopped) this.events?.failed(what);
  }

  private present(frame: VideoFrame) {
    if (this.stopped) { frame.close(); return; }
    this.drawStartedAt = performance.now();
    if (!this.renderer) {
      const { canvas } = this;
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
      }
      this.ctx!.drawImage(frame, 0, 0);
      frame.close();
      this.events?.drawn(performance.now() - this.drawStartedAt);
      return;
    }
    if (this.drawing) {
      if (this.waiting) { this.waiting.close(); this.events?.dropped(this.queued); }
      this.waiting = frame;
      return;
    }
    this.drawing = true;
    this.drew = false;
    this.renderer.draw(frame).then(() => {
      if (!this.stopped && !this.drew) this.events?.dropped(this.queued);
    }, () => this.fail("draw")).finally(() => {
      this.drawing = false;
      const next = this.waiting;
      this.waiting = undefined;
      if (next) this.present(next);
    });
  }
}

interface Renderer {
  afterDraw?: () => void;
  draw(frame: VideoFrame): Promise<void>;
  setOutputSize(width: number, height: number): void;
  setAlgo(algorithm: string): unknown;
  setMwsrOverrides?(overrides: Record<string, number> | null): void;
  dispose(): void;
}

export async function createRenderer(canvas: HTMLCanvasElement | OffscreenCanvas, options: PipelineOptions): Promise<Renderer> {
  const { WebGlRenderer } = await import("../../../../engine/backend/headless/stream/renderers/WebGlRenderer.js");
  return WebGlRenderer.create(canvas as HTMLCanvasElement, { algo: options.algorithm, desynchronized: true, videoCodec: options.videoCodec, yuv444: false });
}

// ---------- in a worker ----------

export type ToWorker =
  | { op: "open"; canvas: OffscreenCanvas; options: PipelineOptions; timeOrigin: number }
  | { op: "configure"; config: VideoDecoderConfig; yuv444: boolean }
  | { op: "decode"; record: ArrayBuffer; key: boolean; timestamp: number; fps: number }
  | { op: "resize"; width: number; height: number }
  | { op: "algorithm"; algorithm: string }
  | { op: "stop" };
export type FromWorker =
  | { op: "ready" } | { op: "unavailable" }
  | { op: "decoded"; width: number; height: number; ms: number; queued: number }
  | { op: "drawn"; ms: number }
  | { op: "dropped"; queued: number }
  | { op: "wantsKeyframe" }
  | { op: "failed"; what: "decode" | "draw" };

/** The page's side of a pipeline in a worker. */
class WorkerPipeline implements VideoPipeline {
  events?: PipelineEvents;
  queued = 0;
  readonly gpu = true;
  private worker: Worker;
  private stopped = false;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.onerror = () => { if (!this.stopped) this.events?.failed("draw"); };
    worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
      if ("queued" in m) this.queued = m.queued;
      const { events } = this;
      if (this.stopped || !events) return;
      if (m.op === "decoded") events.decoded(m.width, m.height, m.ms, m.queued);
      else if (m.op === "drawn") events.drawn(m.ms);
      else if (m.op === "dropped") events.dropped(m.queued);
      else if (m.op === "wantsKeyframe") events.wantsKeyframe();
      else if (m.op === "failed") events.failed(m.what);
    };
  }

  private post(message: ToWorker, transfer: Transferable[] = []) { this.worker.postMessage(message, transfer); }
  configure(config: VideoDecoderConfig, yuv444: boolean) { this.post({ op: "configure", config, yuv444 }); }
  decode(record: ArrayBuffer, key: boolean, timestamp: number, fps: number) { this.post({ op: "decode", record, key, timestamp, fps }, [record]); }
  resize(width: number, height: number) { this.post({ op: "resize", width, height }); }
  setAlgorithm(algorithm: string) { this.post({ op: "algorithm", algorithm }); }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.post({ op: "stop" });
  }
  dispose() {
    this.stopped = true;
    this.worker.terminate();
  }
}

/** Where build.mjs put the worker. Undefined in a bundle made without it, which then stays on the page. */
declare const REMOTE_VIDEO_WORKER: string | undefined;
const workerUrl = typeof REMOTE_VIDEO_WORKER === "string" ? REMOTE_VIDEO_WORKER : undefined;

/** Only Firefox needs the worker. Chromium decodes and draws on the page without falling behind. */
const wantsWorker = () => !!workerUrl && /\bFirefox\//.test(navigator.userAgent) && "transferControlToOffscreen" in HTMLCanvasElement.prototype;

/** A pipeline in a worker, or nothing when it can't run there. The canvas is spent either way. */
function openWorker(canvas: HTMLCanvasElement, options: PipelineOptions) {
  return new Promise<VideoPipeline | undefined>(resolve => {
    let worker: Worker;
    try { worker = new Worker(workerUrl!, { type: "module" }); } catch { return resolve(undefined); }
    const settle = (ok: boolean) => {
      clearTimeout(timer);
      if (ok) return resolve(new WorkerPipeline(worker));
      worker.terminate();
      resolve(undefined);
    };
    const timer = setTimeout(() => settle(false), 4000);
    worker.onerror = () => settle(false);
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => settle(data.op === "ready");
    try {
      const offscreen = canvas.transferControlToOffscreen();
      worker.postMessage({ op: "open", canvas: offscreen, options, timeOrigin: performance.timeOrigin } satisfies ToWorker, [offscreen]);
    } catch { settle(false); }
  });
}

/** The best pipeline this browser runs, with its canvas: in a worker, else on the GPU, else on a plain canvas. */
export async function openPipeline(options: PipelineOptions): Promise<{ canvas: HTMLCanvasElement; video: VideoPipeline }> {
  let canvas = document.createElement("canvas");
  if (options.algorithm === "off") return { canvas, video: new LocalPipeline(canvas) };
  if (wantsWorker()) {
    const video = await openWorker(canvas, options);
    if (video) return { canvas, video };
    canvas = document.createElement("canvas");
  }
  try {
    return { canvas, video: new LocalPipeline(canvas, await createRenderer(canvas, options)) };
  } catch {
    // The browser can reject GPU contexts, including on battery-saving devices.
    canvas = document.createElement("canvas");
    return { canvas, video: new LocalPipeline(canvas) };
  }
}
