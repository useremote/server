import { WebSocket } from "ws";
import type { StreamHost } from "./devices.ts";
import type { FileState } from "./files.ts";
import type { Health } from "./host-health.ts";
import type { PowerState } from "./power.ts";
import type { Term } from "./terminal.ts";
import type { UacState } from "./uac.ts";
import type { WakeState } from "./wake.ts";

// Close codes a viewer acts on. Only "host offline" and "access changed" are worth reconnecting after.
export const Close = {
  ended: 4001, // stopped, revoked, expired or idle
  denied: 4003, // refused, or approval denied
  accessChanged: 4005, // the person's maximum fell below this session's mode: reconnect, and the server lowers the mode
  busy: 4009,
  hostOffline: 4012,
  /** The live stream ended because the tab stayed in the background. The session is held for that person. */
  away: 4013,
  /** The shared stream this viewer watched or controlled restarted (its controller left or was taken over): connect again, as a viewer or the new controller. */
  rejoin: 4014,
  // To the host app.
  replaced: 4000,
  removed: 4401, // credential revoked: forget it
  serverStopped: 4503,
} as const;

export type Host = StreamHost & {
  socket: WebSocket;
  credentialHash: string;
  seen: number;
  health?: Health;
  power: PowerState;
  wake: WakeState;
  terminal?: Term;
  terminalAvailable?: boolean;
  files: FileState;
  uac: UacState;
};

// Only host-link.ts installs and retires connections.
export const connections = new Map<string, Host>();
export const hosts: ReadonlyMap<string, Host> = connections;

export function notifyHostsStopping() {
  for (const { socket } of hosts.values()) {
    if (socket.readyState === WebSocket.OPEN) socket.close(Close.serverStopped, "Remote Server stopped");
  }
}

/** An open socket is usable only while its credential still belongs to the device. */
export function connectedHost(device: { id: string; credentialHash?: string }) {
  const host = hosts.get(device.id);
  if (device.credentialHash && host?.credentialHash === device.credentialHash && host.socket.readyState === WebSocket.OPEN) return host;
}
