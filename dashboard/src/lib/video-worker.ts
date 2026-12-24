// The worker a pipeline runs in (video-pipeline.ts). Built on its own by build.mjs.
import { createRenderer, LocalPipeline, type FromWorker, type ToWorker } from "./video-pipeline.ts";

// The engine's renderer asks the page about the device as it loads.
const scope = globalThis as unknown as Record<string, unknown>;
scope.window ??= globalThis;
scope.document ??= {};

const say = (message: FromWorker) => (postMessage as (message: unknown) => void)(message);
let video: LocalPipeline | undefined;

async function open({ canvas, options, timeOrigin }: Extract<ToWorker, { op: "open" }>) {
  try {
    if (!globalThis.VideoDecoder) throw new Error("No decoder in workers");
    video = new LocalPipeline(canvas, await createRenderer(canvas, options), performance.timeOrigin - timeOrigin);
  } catch { return say({ op: "unavailable" }); }
  video.events = {
    decoded: (width, height, ms, queued) => say({ op: "decoded", width, height, ms, queued }),
    drawn: ms => say({ op: "drawn", ms }),
    dropped: queued => say({ op: "dropped", queued }),
    wantsKeyframe: () => say({ op: "wantsKeyframe" }),
    failed: what => say({ op: "failed", what }),
  };
  say({ op: "ready" });
}

onmessage = ({ data: m }: MessageEvent<ToWorker>) => {
  if (m.op === "open") void open(m);
  else if (m.op === "decode") video?.decode(m.record, m.key, m.timestamp, m.fps);
  else if (m.op === "configure") video?.configure(m.config, m.yuv444);
  else if (m.op === "resize") video?.resize(m.width, m.height);
  else if (m.op === "algorithm") video?.setAlgorithm(m.algorithm);
  else video?.stop();
};
