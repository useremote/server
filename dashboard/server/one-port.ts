// One port that answers http and https (docs/architecture.md#http-and-https-on-one-port).
//
// Tunnels, reverse proxies and computers paired on this one use http://localhost:<port>, and browsers use https at the
// same port. The first byte of a connection tells them apart: a TLS handshake always starts with 0x16, and an http
// request never does. Either way the connection ends up in the same http server, as Node's own https server does it, so
// routes, WebSockets, timeouts and counts see one server.
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { createServer, type SecureContext } from "node:tls";
import { failureClient } from "./activity.ts";
import { isLoopbackHost } from "./server-config.ts";

const TLS_HANDSHAKE = 0x16;

/**
 * Connections that are nobody's yet: before their first byte, or in a TLS handshake. Both end within milliseconds for
 * anyone real, so these are far above ordinary use, and each has a deadline that sending a little doesn't move.
 *
 * `here` is for this computer. Everyone who comes through a tunnel or proxy on it shares that address, so it has no
 * limit per address, and what other computers do can't use up its places. `perAddress` leaves room for a household
 * behind one address, or a proxy on another computer whose connections all return at once after a restart.
 *
 * A full place goes to the newcomer and the oldest is dropped: silent connections can't keep anyone out.
 * Tests lower them.
 */
export const pendingLimits = { here: 1024, network: 512, perAddress: 128, firstByteMs: 15_000, handshakeMs: 15_000 };
/** What drops each of them, oldest first: "here", "network", and one for each address on the network. */
const pending = new Map<string, Set<() => void>>();

/** Counts a connection until the returned function is called, making room for it first. */
function admit(address: string, drop: () => void): () => void {
  const places: [string, number][] = isLoopbackHost(address) ? [["here", pendingLimits.here]]
    : [[failureClient(address), pendingLimits.perAddress], ["network", pendingLimits.network]];
  for (const [name, limit] of places) {
    const oldest = pending.get(name);
    if (oldest && oldest.size >= limit) oldest.values().next().value!();
  }
  for (const [name] of places) pending.set(name, (pending.get(name) ?? new Set()).add(drop));
  return () => {
    for (const [name] of places) if (pending.get(name)?.delete(drop) && !pending.get(name)!.size) pending.delete(name);
  };
}
/** How many wait now. For tests. */
export const pendingNow = () => ({ here: pending.get("here")?.size ?? 0, network: pending.get("network")?.size ?? 0 });

let refused = false;

export type Tls = {
  key: string;
  cert: string;
  /** The certificate for https://localhost (localhost-certificate.ts). Asked for at each handshake, so a new one is used at once. */
  localhost?: () => SecureContext;
};

/**
 * Lets an http server answer https on its port too. Plain http is for this computer only, whatever address the server
 * listens on. Returns how to replace the key and certificate.
 */
export function acceptTls(server: Server, tls: Tls): (next: { key: string; cert: string }) => void {
  const speakHttp = server.listeners("connection") as ((this: Server, socket: Socket) => void)[];
  const http = (socket: Socket) => speakHttp.forEach((listener) => listener.call(server, socket));
  const secure = createServer({
    key: tls.key, cert: tls.cert, minVersion: "TLSv1.2", ALPNProtocols: ["http/1.1"],
    SNICallback: (name, done) => {
      let context: SecureContext | undefined;
      try {
        if (name === "localhost") context = tls.localhost?.();
      } catch (e) {
        return done(e as Error);
      }
      done(null, context);
    },
  });
  /** The handshakes going on, by whose they are: a TLS socket has the addresses of the connection under it. */
  const handshakes = new Map<string, () => void>();
  const whose = (s: Socket) => `${s.remoteAddress} ${s.remotePort} ${s.localAddress}`;
  secure.on("secureConnection", (socket) => {
    handshakes.get(whose(socket))?.();
    http(socket);
  });
  secure.on("tlsClientError", (_e, socket) => socket.destroy());

  /** What the http server doesn't know yet: connections before their first byte, and the ones under a TLS session. */
  const raw = new Set<Socket>();
  server.removeAllListeners("connection");
  server.on("connection", (socket: Socket) => {
    // Gone already.
    if (!socket.remoteAddress) return void socket.destroy();
    const drop = () => { settled(); socket.destroy(); };
    const leave = admit(socket.remoteAddress, drop);
    let deadline = setTimeout(drop, pendingLimits.firstByteMs).unref();
    const settled = () => { clearTimeout(deadline); leave(); };
    raw.add(socket);
    socket.once("close", () => { raw.delete(socket); settled(); });
    socket.on("error", drop);
    socket.on("end", drop);
    socket.once("data", (first: Buffer) => {
      socket.pause();
      socket.off("end", drop);
      const encrypted = first[0] === TLS_HANDSHAKE;
      if (!encrypted && !isLoopbackHost(socket.localAddress ?? "")) {
        if (!refused) console.error("Refused plain http from another computer. Only https reaches this server from the network.");
        refused = true;
        return drop();
      }
      socket.unshift(first);
      if (encrypted) {
        clearTimeout(deadline);
        deadline = setTimeout(drop, pendingLimits.handshakeMs).unref();
        const name = whose(socket);
        const done = () => { settled(); if (handshakes.get(name) === done) handshakes.delete(name); };
        handshakes.set(name, done);
        socket.once("close", done);
        // As an https server has it: a client that hangs up ends the connection.
        socket.allowHalfOpen = false;
        secure.emit("connection", socket);
      } else {
        settled();
        raw.delete(socket);
        socket.off("error", drop);
        http(socket);
        socket.resume();
      }
    });
  });
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    closeAll();
    for (const socket of raw) socket.destroy();
  };
  return (next) => secure.setSecureContext({ key: next.key, cert: next.cert, minVersion: "TLSv1.2" });
}
