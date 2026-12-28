import { WebSocket } from "ws";
import { endFiles, filesFrame, filesHealth, filesMessage } from "./files.ts";
import { healthReport, type Health, type System } from "./host-health.ts";
import { readHostMessage, recordKind, type HostMessage } from "./host-message.ts";
import { Close, connections, type Host } from "./host-state.ts";
import { powerMessage, readPower } from "./power.ts";
import { endTerminal, terminalMessage } from "./terminal.ts";
import { testValue } from "./testing.ts";
import { hostTransfer, hostTransferFrame } from "./transfer.ts";
import { uacFrame, uacHost, uacMessage, type UacHooks } from "./uac.ts";
import { readWakeReport, wakeHealth, wakeMessage } from "./wake.ts";

export const HEARTBEAT_MS = Number(testValue("HEARTBEAT_MS")) || 15_000;
// Reuse the control socket heartbeat. Keep the host leg separate from viewer RTT.
const hostTiming = new WeakMap<WebSocket, { sent: number; rtt?: number; measured?: number }>();
export function probeHost(socket: WebSocket) {
  const timing = hostTiming.get(socket);
  if (!timing) return socket.ping();
  timing.sent = performance.now();
  socket.ping(String(timing.sent));
}

/** The host leg's last round trip, while it is fresh. */
export function hostRtt(host: Host) {
  const timing = hostTiming.get(host.socket);
  return timing?.measured !== undefined && performance.now() - timing.measured < 2 * HEARTBEAT_MS ? timing.rtt : undefined;
}

type Viewer = NonNullable<Host["viewer"]>;
type Device = {
  uac: UacHooks;
  requestKeyframe(): void;
  stop(host: Host): void;
  presence(online: boolean): void;
  recheck(viewer: Viewer): boolean;
  unpair(): void;
  health(report: Health & System, identity: unknown): void;
  stream(message: HostMessage): void;
  frame(viewer: Viewer, record: Buffer): void;
};

function disconnect(host: Host) {
  host.power.pending?.finish({ result: "disconnected" });
  host.wake.pending?.finish({ result: "disconnected" });
  endTerminal(host);
  host.uac.close();
  endFiles(host.files);
}

/** Only the socket that proved the current device credential can deliver records or take the device offline. */
export function connectHost(deviceId: string, socket: WebSocket, credentialHash: string, device: Device): Host {
  const previous = connections.get(deviceId);
  if (previous) {
    device.stop(previous);
    previous.socket.close(Close.replaced, "Replaced by a new connection");
    disconnect(previous);
  }
  // A connection that replaces another one changes nothing: the device was online all along.
  else device.presence(true);
  const host: Host = {
    socket, credentialHash, seen: Date.now(), watchers: [], requestKeyframe: device.requestKeyframe,
    power: { actions: [] }, wake: { adapters: [], relay: false },
    files: { read: false, write: false, sessions: new Set() }, uac: uacHost(socket, device.uac),
  };
  const timing: NonNullable<ReturnType<typeof hostTiming.get>> = { sent: -1 };
  hostTiming.set(socket, timing);
  socket.on("pong", data => {
    if (connections.get(deviceId) !== host) return;
    host.seen = Date.now();
    if (timing.sent < 0 || data.toString() !== String(timing.sent)) return;
    timing.measured = performance.now();
    timing.rtt = Math.round(timing.measured - timing.sent);
    timing.sent = -1;
  });
  connections.set(deviceId, host);
  socket.once("close", () => {
    if (connections.get(deviceId) !== host) return;
    disconnect(host);
    device.stop(host);
    connections.delete(deviceId);
    device.presence(false);
  });
  socket.on("message", (data, binary) => {
    if (connections.get(deviceId) !== host || socket.readyState !== WebSocket.OPEN) return;
    // Expiry may end the stream. Messages for the device itself still count.
    const viewer = host.viewer;
    if (!binary && viewer && Date.now() >= viewer.until) device.recheck(viewer);
    if (!Buffer.isBuffer(data)) return socket.close(Close.denied);
    if (binary) {
      const kind = recordKind(data);
      if (kind === "uac") return uacFrame(deviceId, host.uac, data.subarray(16));
      if (kind === "files") return filesFrame(host, data);
      if (!viewer || viewer.pending || data.length < 18 || data.compare(viewer.prefix, 0, 16, 0, 16) !== 0) return;
      if (Date.now() >= viewer.until && !device.recheck(viewer)) return;
      const record = data.subarray(16);
      if (kind === "transfer") return hostTransferFrame(viewer, record);
      return device.frame(viewer, record);
    }
    const message = readHostMessage(data);
    if (!message) return socket.close(Close.denied);
    if (message === "ignore") return;
    switch (message.op) {
      case "unpair": return device.unpair();
      case "transfer": return hostTransfer(host.viewer, message);
      case "uac-link": case "uac-begin": return uacMessage(deviceId, host.uac, message);
      case "power-result": return powerMessage(host.power, message);
      case "wake-result": return wakeMessage(host.wake, message);
      case "health": {
        const report = healthReport(message);
        if (!report) return socket.close(Close.denied);
        filesHealth(host.files, message.files);
        host.power.actions = readPower(message.power);
        wakeHealth(deviceId, host, readWakeReport(message.wake));
        host.terminalAvailable = message.terminal === true;
        return device.health(report, message.identity);
      }
      case "ended": return device.stream(message);
      case "participant-end":
        if (typeof message.id !== "string") return socket.close(Close.denied);
        // fall through
      case "consent": case "secure-desktop": case "stream-refused":
        try { return device.stream(message); }
        catch { return socket.close(Close.denied); }
    }
    if (message.op.startsWith("files")) return filesMessage(host, message);
    if (message.op.startsWith("terminal-")) return terminalMessage(host, message);
    socket.close(Close.denied);
  });
  return host;
}
