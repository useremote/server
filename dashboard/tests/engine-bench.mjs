// Local Windows benchmark of the engine on this computer's GPU. It sends no input and never mutes sound.
// A small grey window in the top-left corner scrolls a texture so the desktop changes every refresh. Nothing flashes. Build Remote Connect first
// (its checkout: connect-dir.ts), or set REMOTE_ENGINE_EXE to an installed remote-engine.exe. NVIDIA statistics need nvidia-smi.
// Output: one JSON line per run, then a table.
import { chromium } from "playwright-core";
import { promisify } from "node:util";
import { execFile, execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const engine = process.env.REMOTE_ENGINE_EXE || join((await import("./connect-dir.ts")).connectDir, "target", "release", "remote-engine.exe");
if (/headless[-_]shell/i.test(process.env.REMOTE_CHROMIUM ?? "")) throw new Error("Use a full Chromium executable so the capture target appears on the desktop.");
const SECONDS = Number(process.env.REMOTE_BENCH_SECONDS) || 8;
const only = process.env.REMOTE_BENCH_ONLY?.split(",");
const all = [
  { name: "1080p60 h264", w: 1920, h: 1080, fps: 60, latency: true },
  { name: "1080p144 h264", w: 1920, h: 1080, fps: 144, latency: true },
  { name: "1440p60 h264", w: 2560, h: 1440, fps: 60, latency: true },
  { name: "1440p144 h264", w: 2560, h: 1440, fps: 144, latency: true },
  { name: "1080p144 hevc", w: 1920, h: 1080, fps: 144, codec: "hevc" },
  { name: "1080p60 av1", w: 1920, h: 1080, fps: 60, codec: "av1" },
  { name: "1080p60 h264 D3D11", w: 1920, h: 1080, fps: 60, pipeline: 11 },
  { name: "1080p60 h264 D3D12", w: 1920, h: 1080, fps: 60, pipeline: 12 },
  { name: "1080p60 h264 4:4:4", w: 1920, h: 1080, fps: 60, yuv444: 1 },
  { name: "1080p60 h264 intra refresh", w: 1920, h: 1080, fps: 60, intra: 1 },
  { name: "1080p60 h264 preset 1", w: 1920, h: 1080, fps: 60, preset: 1 },
];
const selected = only ? all.filter(r => only.includes(r.name)) : all;
// Alternate the order for successive pairs to reduce bias from warm-up and other desktop activity.
const reference = process.env.REMOTE_BENCH_REFERENCE;
const runs = reference ? selected.flatMap((r, index) => (index % 2 ? ["dev", "reference"] : ["reference", "dev"])
  .map(build => ({ ...r, build }))) : selected;

// The 25 fields of the engine's settings line, see packages/engine-client.
const settings = r => [r.w, r.h, r.fps, r.kbps ?? (r.w > 1920 ? 40000 : 20000), 0, 1, -1, r.codec ?? "h264", 0, r.yuv444 ?? 0, 0, "all",
  1, 1, 0, r.intra ?? 0, 20, r.pipeline ?? 0, -1, r.preset ?? 0, 0, 0, 0, 0, -1].join(" ") + "\n";

const runTool = promisify(execFile);
async function nvidia() {
  try {
    return (await runTool("nvidia-smi", ["--query-gpu=utilization.gpu,utilization.encoder,encoder.stats.averageFps,encoder.stats.averageLatency,name",
      "--format=csv,noheader,nounits"], { encoding: "utf8" })).stdout.trim().split(", ");
  } catch {
    return null;
  }
}
const cpuMs = pid => Number(execFileSync("powershell", ["-NoProfile", "-Command",
  `$p = Get-Process -Id ${pid}; "$($p.TotalProcessorTime.TotalMilliseconds) $($p.WorkingSet64)"`], { encoding: "utf8" }).trim().split(" ")[0]);
const memory = pid => Number(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: "utf8" }).trim());
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : NaN; };

const browser = await chromium.launch({ headless: false, executablePath: process.env.REMOTE_CHROMIUM, args: ["--window-position=0,0", "--window-size=360,280", "--disable-background-timer-throttling"] });
const page = await browser.newPage({ viewport: { width: 340, height: 200 } });
// No flashing: one fixed, low-contrast grey texture (values 96 to 160) that only moves. Throughput scrolls it
// every refresh; a latency sample shifts it once, which changes every pixel without changing brightness.
await page.setContent(`<body style="margin:0;background:#808080"><canvas width=340 height=200></canvas><script>
  const c = document.querySelector("canvas").getContext("2d");
  const tile = document.createElement("canvas"); tile.width = 680; tile.height = 200;
  const t = tile.getContext("2d"), img = t.createImageData(680, 200);
  let seed = 17;
  for (let i = 0; i < img.data.length; i += 4) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; const v = 96 + (seed >>> 26); img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
  t.putImageData(img, 0, 0);
  let x = 0, run = false;
  const paint = () => c.drawImage(tile, -(x % 340), 0);
  window.paints = 0;
  function draw() { if (run) { window.paints++; x += 3; paint(); } requestAnimationFrame(draw); }
  paint(); draw(); window.animate = on => { run = on; };
  window.shift = () => new Promise(r => { x += 37; paint(); requestAnimationFrame(() => r()); });
</script></body>`);

const results = [];
try {
  for (const run of runs) {
    const child = spawn(run.build === "reference" ? reference : engine, ["view"], { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", d => { err += d; });
    let buf = Buffer.alloc(0), first = 0, keys = 0;
    const frames = []; // [arrival ms, bytes]
    child.stdout.on("data", d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (buf.length < 4 + n) break;
        if (buf[4] === 1 || buf[4] === 2) {
          const now = performance.now();
          if (!first) first = now;
          if (buf[4] === 1) keys++;
          frames.push([now, n - 1]);
        }
        buf = buf.subarray(4 + n);
      }
    });
    const exited = new Promise(resolve => child.once("exit", code => resolve(code)));
    const t0 = performance.now();
    child.stdin.write(settings(run));
    const early = await Promise.race([exited, delay(2500).then(() => null)]);
    if (early !== null || !frames.length) {
      results.push({ name: run.name, build: run.build, error: (err.trim() || "exit " + early).slice(0, 160) });
      console.log(JSON.stringify(results.at(-1)));
      child.kill();
      continue;
    }
    // Throughput: the corner window repaints every refresh.
    await page.bringToFront();
    await page.evaluate(() => window.animate(true));
    await delay(500);
    const cpu0 = cpuMs(child.pid);
    const paints = await page.evaluate(() => window.paints);
    const from = performance.now(), count0 = frames.length;
    const gpu = [];
    for (let s = 0; s < SECONDS; s++) {
      await delay(1000);
      const n = await nvidia();
      if (n) gpu.push(n);
    }
    const to = performance.now();
    const repaints = await page.evaluate(() => window.paints) - paints;
    const window = frames.slice(count0).filter(([t]) => t <= to);
    const seconds = (to - from) / 1000;
    const cpu = (cpuMs(child.pid) - cpu0) / (to - from) * 100;
    const ram = memory(child.pid);
    const intervals = window.slice(1).map(([t], i) => t - window[i][0]);
    const target = 1000 / run.fps;
    const fps = window.length / seconds;
    const result = {
      name: run.name, build: run.build, sourceFps: +(repaints / seconds).toFixed(1), firstFrameMs: Math.round(first - t0), fps: +fps.toFixed(1),
      expectedFps: run.fps, cadenceShortfallPct: +Math.max(0, 100 * (1 - fps / run.fps)).toFixed(1),
      lateIntervals: intervals.filter(i => i > target * 1.5).length, p99IntervalMs: +pct(intervals, 0.99).toFixed(1),
      mbps: +(window.reduce((a, [, b]) => a + b, 0) * 8 / seconds / 1e6).toFixed(1), keyframes: keys,
      cpuPctOneCore: +cpu.toFixed(1), workingSetMB: Math.round(ram / 1048576),
      gpuPct: gpu.length ? median(gpu.map(g => +g[0])) : null, nvencPct: gpu.length ? median(gpu.map(g => +g[1])) : null,
      nvencAvgLatencyUs: gpu.length ? median(gpu.map(g => +g[3])) : null, gpu: gpu[0]?.[4] ?? null,
    };
    // Estimated change to next large video packet. Unrelated desktop activity may trigger it. No decoding or presentation.
    if (run.latency) {
      await page.evaluate(() => window.animate(false));
      await delay(400);
      const samples = [];
      for (let i = 0; i < 30; i++) {
        await delay(120);
        const before = frames.length, sent = performance.now();
        await page.evaluate(() => window.shift());
        const deadline = performance.now() + 500;
        while (performance.now() < deadline) {
          const hit = frames.slice(before).find(([t, b]) => t >= sent && b > 2500);
          if (hit) { samples.push(hit[0] - sent); break; }
          await delay(1);
        }
      }
      result.estimatedChangeToPacketMs = { median: +median(samples).toFixed(1), p95: +pct(samples, 0.95).toFixed(1), samples: samples.length };
    }
    results.push(result);
    console.log(JSON.stringify(result));
    child.stdin.end();
    child.kill();
    await exited;
    await page.evaluate(() => window.animate(false));
    await delay(800);
  }
} finally {
  await browser.close();
}
console.table(results.map(r => r.error ? { name: r.name, error: r.error } : {
  name: r.name, build: r.build, source: r.sourceFps, fps: r.fps, "shortfall %": r.cadenceShortfallPct, late: r.lateIntervals, Mbps: r.mbps, "CPU % core": r.cpuPctOneCore,
  "GPU %": r.gpuPct, "NVENC %": r.nvencPct, "est. change to packet ms": r.estimatedChangeToPacketMs?.median ?? "",
}));
