import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { test } from "node:test";
import { streamConfig } from "@remote/engine-client";

test("color negotiation only requests a profile both sides support", () => {
  const host = {
    codecs: ["hevc", "h264"], hdrCodecs: ["hevc"], yuv444: ["hevc"], hardware: true, hdr: true,
    gpus: [{ name: "Second GPU", number: 1, codecs: ["hevc", "h264"], hdrCodecs: [], yuv444: [] }],
  } as const;
  const configuration = (device: Record<string, unknown>, viewer: Record<string, "hardware" | "software">, displayHdr: boolean) => {
    const { config } = streamConfig({}, device, {}, "view", { host: {
      ...host, codecs: [...host.codecs], hdrCodecs: [...host.hdrCodecs], yuv444: [...host.yuv444],
      gpus: host.gpus.map(g => ({ ...g, codecs: [...g.codecs], hdrCodecs: [], yuv444: [] })),
    }, viewer, displayHdr });
    return config.split(" ").slice(7, 10);
  };
  const both = { hevcHdr: "hardware", hevc444: "hardware", hevc: "hardware" } as const;
  assert.deepEqual(configuration({}, both, true), ["hevc", "1", "1"]);
  assert.deepEqual(configuration({}, { hevc444: "hardware" }, false), ["hevc", "0", "1"]);
  assert.deepEqual(configuration({}, { hevc: "hardware" }, true), ["hevc", "0", "0"]);
  assert.deepEqual(configuration({ hdr_enabled: false, chroma_444_enabled: false }, both, true), ["hevc", "0", "0"]);
  assert.deepEqual(configuration({ encoder_gpu: "1:Second GPU" }, both, true), ["hevc", "0", "0"]);
});

test("the relay forwards the actual color format", async () => {
  const path = mkdtempSync(join(tmpdir(), "remote-session-color-"));
  const origin = "http://localhost:5173";
  Object.assign(process.env, { REMOTE_ORIGIN: origin, REMOTE_TEST_ADMIN_INPUT: "1", REMOTE_AUTH_FILE: join(path, "auth.json") });
  const { createApp } = await import("./app.ts");
  const { hashToken, update } = await import("./store.ts");
  const owner = "o".repeat(43), credential = "c".repeat(43), device = "d".repeat(32);
  const server = createApp().listen(0, "127.0.0.1");
  const sockets: WebSocket[] = [];
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const ws = "ws://127.0.0.1:" + addr.port;
    const now = Date.now();
    update(d => {
      d.owner = { id: "owner", name: "Owner", username: "owner" };
      d.devices = [{ id: device, name: "Office", type: "desktop", credentialHash: hashToken(credential), ownerId: "owner", settings: {} }];
      d.sessions[hashToken(owner)] = { createdAt: now, expiresAt: now + 60_000 };
    });
    const receive = async (socket: WebSocket) => {
      const [raw] = await once(socket, "message", { signal: AbortSignal.timeout(3000) });
      return JSON.parse(raw.toString());
    };
    const host = new WebSocket(ws + "/api/host", { headers: { authorization: "Bearer " + credential, "x-remote-device": device } });
    sockets.push(host);
    assert.equal((await receive(host)).op, "paired");
    host.send(JSON.stringify({ op: "health", adminInput: true, enabled: true, uptime: 1, monitors: [] }));
    const view = async (token: string) => {
      const viewer = new WebSocket(ws + "/api/stream/" + device, { headers: { origin, cookie: "__Host-remote_session=" + token } });
      sockets.push(viewer);
      await once(viewer, "open");
      const intro = receive(viewer), start = receive(host);
      viewer.send(JSON.stringify({ access: "full" }));
      const request = await start;
      assert.equal((await intro).sessionId, request.id);
      return { viewer, request };
    };
    const session = await view(owner);
    const color = receive(session.viewer);
    host.send(Buffer.concat([Buffer.from(session.request.id, "hex"), Buffer.from([6, 2])]));
    assert.deepEqual(await color, { colorFormat: "444" });
  } finally {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(path, { recursive: true, force: true });
  }
});
