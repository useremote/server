// Tests only: pairs a computer the way Remote Connect does (Remote Connect's src/bridge.rs `redeem`). Asks Add device for a
// code as `cookie`, reads it, opens /api/enroll and answers the challenge with the HMAC, then checks the server's proof.
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { decodeCode, enrollId, enrollProof } from "./pairing-code.ts";

export type Issued = { id: string; code: string; link: string; expiresIn: number; removeAfter: string; pinned: boolean };

export async function issueCode(base: string, origin: string, cookie: string, body: object = {}) {
  const response = await fetch(base + "/api/devices/codes", { method: "POST", headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, 201, await response.clone().text());
  return await response.json() as Issued;
}

async function next(socket: WebSocket) {
  const [payload] = await once(socket, "message", { signal: AbortSignal.timeout(3000) });
  return JSON.parse(payload.toString());
}

/**
 * Redeems `code` at ws(s) `ws` + /api/enroll. `pin` is the key this "host" saw, which only matters when it differs from
 * the code's. Resolves with the enrolled reply, or rejects with the close code and reason.
 */
export async function redeem(ws: string, code: string, opts: { name?: string; type?: string; headers?: Record<string, string>; pin?: string } = {}) {
  const parts = decodeCode(code);
  assert.ok(parts, "a well-formed code");
  const socket = new WebSocket(ws + "/api/enroll", { headers: opts.headers });
  const closed = once(socket, "close").then(([code, reason]) => ({ code: code as number, reason: String(reason) }));
  await once(socket, "open");
  socket.send(JSON.stringify({ op: "enroll", v: 2, name: opts.name ?? "Lab", type: opts.type ?? "desktop" }));
  const challenge = await Promise.race([next(socket), closed]);
  if (!challenge.op) throw Object.assign(new Error("closed " + challenge.code), challenge);
  assert.equal(challenge.op, "challenge");
  const pin = opts.pin ?? parts.pin;
  socket.send(JSON.stringify({ op: "redeem", id: enrollId(parts.secret, challenge.nonce, parts.origin, pin) }));
  const reply = await Promise.race([next(socket), closed]);
  if (reply.op !== "enrolled") throw Object.assign(new Error("closed " + reply.code), reply);
  assert.equal(reply.proof, enrollProof(parts.secret, challenge.nonce, parts.origin, pin), "the server proves it holds the secret");
  return reply as { op: "enrolled"; deviceId: string; credential: string; expiresAt?: number; serverTime: number; proof: string };
}

/** Pairs a new device as `cookie` (who must be allowed to add devices, recently verified) and returns its id and credential. */
export async function pairDevice(base: string, origin: string, cookie: string, name = "Lab", type = "desktop", body: object = {}) {
  const { code } = await issueCode(base, origin, cookie, body);
  const { deviceId, credential, expiresAt } = await redeem(base.replace(/^http/, "ws"), code, { name, type });
  return { deviceId, credential, expiresAt };
}
