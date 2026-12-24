// The automatic codec: what the host's engine encodes (`remote-engine probe`, in its health report) meets what the
// viewer's browser decodes (src/lib/stream.ts decoderReport), and a codec chosen for the device is kept.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { chooseCodec, readDecoders, readEncoders, streamConfig, type EncoderReport } from "@remote/engine-client";

const dir = mkdtempSync(join(tmpdir(), "remote-codec-"));
const origin = "http://localhost:5173";
Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: join(dir, "auth.json"), REMOTE_TEST_HEARTBEAT_MS: "1000" });
// Imported only after REMOTE_AUTH_FILE is set: settings.ts loads the server config, which fixes the data file.
const { viewerSettings } = await import("./settings.ts");
const { createApp } = await import("./app.ts");
const { load, update, createSession } = await import("./store.ts");

const nvidia: EncoderReport = { codecs: ["av1", "hevc", "h264"], hardware: true, yuv444: ["hevc", "h264"], hdr: true };
const all = { av1: "hardware", hevc: "hardware", h264: "hardware" } as const;

test("auto takes HEVC, then AV1, then H.264, each where both ends do it in hardware", () => {
  assert.equal(chooseCodec("auto", nvidia, all), "hevc");
  assert.equal(chooseCodec(undefined, nvidia, all), "hevc", "a device saved before the setting existed is automatic, as the dashboard shows it");
  assert.equal(chooseCodec("auto", { ...nvidia, codecs: ["hevc", "h264"] }, all), "hevc", "an RTX 30 encodes no AV1");
  assert.equal(chooseCodec("auto", nvidia, { av1: "hardware", hevc: "software", h264: "hardware" }), "av1", "AV1 before H.264");
  assert.equal(chooseCodec("auto", nvidia, { av1: "software", hevc: "software", h264: "hardware" }), "h264", "never AV1 decoded in software");
  assert.equal(chooseCodec("auto", { ...nvidia, codecs: ["hevc", "h264"] }, { av1: "hardware", h264: "hardware" }), "h264");
});

test("the Performance preset asks H.264 first where the viewer decodes it in hardware", () => {
  assert.equal(chooseCodec("auto", nvidia, all, { performance: true }), "h264");
  assert.equal(chooseCodec("auto", nvidia, { hevc: "hardware", h264: "software" }, { performance: true }), "hevc");
  assert.equal(chooseCodec("auto", nvidia, all, { performance: true, hdr: true }), "hevc", "HDR needs 10 bits");
  assert.equal(chooseCodec("hevc", nvidia, all, { performance: true }), "hevc", "a chosen codec is kept");
});

test("auto is H.264 without both reports, on a software encoder, or with nothing in common", () => {
  assert.equal(chooseCodec("auto", undefined, all), "h264", "a host that predates the probe");
  assert.equal(chooseCodec("auto", nvidia, undefined), "h264", "a viewer that predates the report");
  assert.equal(chooseCodec("auto", nvidia, {}), "h264", "a browser too slow to answer");
  assert.equal(chooseCodec("auto", { codecs: ["h264"], hardware: false, yuv444: [], hdr: false }, all), "h264");
  assert.equal(chooseCodec("auto", { codecs: [], hardware: true, yuv444: [], hdr: false }, all), "h264");
  assert.equal(chooseCodec("auto", { ...nvidia, codecs: ["av1"] }, { h264: "hardware" }), "h264");
});

test("a chosen codec is kept, and 4:4:4 and HDR steer the automatic one", () => {
  for (const codec of ["h264", "hevc", "av1"] as const) assert.equal(chooseCodec(codec, nvidia, { h264: "hardware" }), codec);
  assert.equal(chooseCodec("vp9", nvidia, all), "h264");
  assert.equal(chooseCodec("auto", nvidia, { hevc: "software", h264: "hardware", av1: "hardware" }), "av1");
  assert.equal(chooseCodec("auto", nvidia, { hevc: "software", h264: "hardware", av1: "hardware" }, { yuv444: true }), "h264", "NVENC has no 4:4:4 in AV1");
  assert.equal(chooseCodec("auto", { ...nvidia, codecs: ["hevc", "h264"] }, { hevc: "software", h264: "hardware" }, { hdr: true }), "h264");
  assert.equal(chooseCodec("auto", { ...nvidia, codecs: ["hevc", "h264"] }, all, { hdr: true }), "hevc");
});

test("reports from hosts and viewers are checked, never passed through", () => {
  assert.deepEqual(readEncoders({ codecs: ["h264", "av1"], hardware: true, yuv444: [], hdr: false, extra: 1 }),
    { codecs: ["av1", "h264"], hardware: true, yuv444: [], hdr: false });
  for (const bad of [null, [], "h264", { codecs: ["vp9"], hardware: true, yuv444: [], hdr: false },
    { codecs: ["h264", "h264"], hardware: true, yuv444: [], hdr: false }, { codecs: ["h264"], hardware: 1, yuv444: [], hdr: false },
    { codecs: ["h264"], hardware: true, hdr: false }]) assert.equal(readEncoders(bad), undefined, JSON.stringify(bad));
  assert.deepEqual(readDecoders({ hevc: "hardware", h264: "software" }), { hevc: "hardware", h264: "software" });
  for (const bad of [null, [], { vp9: "hardware" }, { h264: true }, { h264: "maybe" }]) assert.equal(readDecoders(bad), undefined);
  assert.equal(streamConfig({}, { video_codec: "auto" }, {}, "full", { host: nvidia, viewer: all }).config.split(" ")[7], "hevc");
  const performance = viewerSettings({ stream_preset: "performance" });
  assert.equal(streamConfig({}, { video_codec: "auto" }, performance, "full", { host: nvidia, viewer: all }).config.split(" ")[7], "h264",
    "the preset reaches the choice through the viewer's settings");
});

const server = createApp().listen(0, "127.0.0.1");
await once(server, "listening");
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the dashboard negotiates the codec between a host's probe and a viewer's decoders", { timeout: 15000 }, async () => {
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port, ws = base.replace("http:", "ws:");
  update(d => { d.owner = { id: "owner", name: "Owner", username: "owner" }; });
  const cookie = "__Host-remote_session=" + createSession(load().revision);
  const receive = async (socket: WebSocket) => JSON.parse((await once(socket, "message", { signal: AbortSignal.timeout(3000) }))[0].toString());

  const { pairDevice } = await import("./pair-for-tests.ts");
  const { deviceId, credential } = await pairDevice(base, origin, cookie);
  const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": deviceId } });
  assert.equal((await receive(host)).op, "paired");
  const health = (codecs?: unknown) => host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [{ id: 0, name: "One" }], codecs }));

  const stream = async (decoders?: unknown) => {
    const viewer = new WebSocket(ws + "/api/stream/" + deviceId, { headers: { origin, cookie } });
    const start = receive(host);
    await once(viewer, "open");
    const intro = receive(viewer);
    viewer.send(JSON.stringify({ access: "view", decoders }));
    const { op, options } = await start;
    assert.equal(op, "start");
    const { codec } = await intro;
    assert.equal(options.split(" ")[7], codec, "the host encodes what the viewer is told to decode");
    // The host leg is the heartbeat's measurement, reported only while it is fresh (two heartbeats, 200 ms here).
    // A slow runner can stall the loop past that (a synchronous settings write), so the viewer pings right after
    // the host has answered a heartbeat. The pong travels on another socket, so a few heartbeats are allowed.
    let sample: { pong?: boolean; hostRttMs?: number } = {};
    for (let attempt = 0; attempt < 5 && !Number.isFinite(sample.hostRttMs); attempt++) {
      await once(host, "ping", { signal: AbortSignal.timeout(3000) });
      await new Promise(resolve => setTimeout(resolve, 10));
      // Other messages (the participants list) may arrive first.
      const pong = new Promise<typeof sample>(resolve => viewer.on("message", function heard(data) {
        const message = JSON.parse(data.toString());
        if (!message.pong) return;
        viewer.off("message", heard);
        resolve(message);
      }));
      viewer.send("ping");
      sample = await pong;
    }
    assert.ok(Number.isFinite(sample.hostRttMs) && sample.hostRttMs! >= 0, "a fresh heartbeat measurement reaches the viewer");
    const stopped = receive(host);
    viewer.close();
    assert.equal((await stopped).op, "stop");
    return codec;
  };
  const rtx30 = { codecs: ["hevc", "h264"], hardware: true, yuv444: ["hevc", "h264"], hdr: true };
  const setCodec = (value: string) => update(d => { d.devices.find(x => x.id === deviceId)!.settings.video_codec = value; });
  const settled = async (codecs?: unknown) => {
    health(codecs);
    // The health report and the viewer arrive on different sockets.
    await new Promise(resolve => setTimeout(resolve, 100));
  };

  setCodec("auto");
  await settled();
  assert.equal(await stream(all), "h264", "a host without the probe streams H.264");
  await settled(rtx30);
  assert.equal(await stream(all), "hevc");
  assert.equal(await stream({ av1: "hardware", hevc: "software", h264: "hardware" }), "h264", "this host encodes no AV1");
  assert.equal(await stream({ hevc: "software", h264: "hardware" }), "h264");
  assert.equal(await stream(), "h264", "a viewer without the report gets H.264");
  assert.equal(await stream({ vp9: "hardware" }), "h264", "an invalid report counts as none");
  await settled({ codecs: ["vp9"], hardware: true, yuv444: [], hdr: false });
  assert.equal(await stream(all), "h264", "an invalid host report counts as none");
  await settled(rtx30);
  setCodec("h264");
  assert.equal(await stream(all), "h264", "a codec chosen for the device is kept");
  setCodec("av1");
  assert.equal(await stream({ h264: "hardware" }), "av1");
  host.terminate();
});
