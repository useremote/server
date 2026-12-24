// Restart, sleep and shut down for paired computers. For whoever manages the device with Control, and only what the
// computer offers.
//
// The dashboard never sends a command line: a host is asked for one of three fixed actions and decides itself
// (Remote Connect's src/power.rs). A request needs, in order:
// - the person's own sign-in session, and that they manage the device and can control it (access.ts);
// - the device's current host connection, with the credential the device is registered with;
// - an action the host offers now: it offers only what was allowed on the computer itself, and nothing under its
//   emergency lock;
// - a confirmation they gave in a dialog: a single-use intent, bound to the session, device, action and host
//   connection, that expires;
// - no other power request waiting for that computer, and at most a few per device in ten minutes.
// Each request, and the host's answer or silence, is recorded in the activity log.
// Wake is separate (wake.ts): an offline computer has no host connection, so another computer on its network sends it.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import { connectedHost, type Host } from "./host-state.ts";
import { config } from "./config.ts";
import { cookies, HttpError, jsonBody, send, text, type Routes } from "./http.ts";
import { hashToken, identity, load, type AuthData } from "./store.ts";
import { held, manages } from "./access.ts";
import { activity, clientAddress, powerRequested } from "./activity.ts";
import { testValue } from "./testing.ts";

export const POWER_ACTIONS = ["restart", "sleep", "shutdown"] as const;
export type PowerAction = (typeof POWER_ACTIONS)[number];
const LABEL: Record<PowerAction, string> = { restart: "Restart", sleep: "Sleep", shutdown: "Shut down" };
const isAction = (value: unknown): value is PowerAction => POWER_ACTIONS.includes(value as PowerAction);

/** How long a confirmation dialog stays valid, how long the host may act on a request, and how long to wait for its answer. */
const INTENT_MS = 120_000;
const REQUEST_MS = 10_000;
const ANSWER_MS = Number(testValue("POWER_ANSWER_MS")) || REQUEST_MS;
const MAX_INTENTS = 200;
const PER_DEVICE = 3;
const WINDOW_MS = 600_000;

type Answer = { result: "accepted" } | { result: "refused"; reason: string } | { result: "timeout" } | { result: "disconnected" };
type Pending = { id: string; finish: (answer: Answer) => void };
export type PowerState = { actions: PowerAction[]; pending?: Pending };
type Intent = { session: string; deviceId: string; action: PowerAction; socket: WebSocket; credentialHash: string; expires: number };

const intents = new Map<string, Intent>(); // by intent id
const recent = new Map<string, number[]>(); // request times by device id

export function readPower(value: unknown) {
  return Array.isArray(value) && value.length <= POWER_ACTIONS.length ? POWER_ACTIONS.filter(a => value.includes(a)) : [];
}

export function powerMessage(power: PowerState, m: { id?: unknown; result?: unknown; reason?: unknown }) {
  // An answer to nothing waiting is dropped: it cannot confirm a request it doesn't match.
  const pending = power.pending;
  if (pending && m.id === pending.id) {
    if (m.result === "accepted") pending.finish({ result: "accepted" });
    else if (m.result === "refused") pending.finish({ result: "refused", reason: reasonText(m.reason) });
  }
}

const reasonText = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 120 && !/[\u0000-\u001f]/.test(value) ? value.trim() : "No reason given.";

/** Whoever holds this session, when they manage the device and can control it. */
export function deviceManager(req: IncomingMessage, deviceId: string | undefined) {
  const d = load();
  const token = cookies(req)[config.sessionCookie];
  const person = identity(token, d);
  const mine = held(d, person?.id, deviceId);
  if (!token || !d.owner || !person || !mine || mine.access === "view" || !manages(d, person.id, deviceId)) throw new HttpError(403, "Only people who manage this device can do this.");
  return { d, token, person, journal: d.owner.id };
}

/** The device and its current, registered host connection. */
function target(d: AuthData, deviceId: string) {
  const device = d.devices.find(x => x.id === deviceId);
  if (!device) throw new HttpError(404, "Device not found.");
  if (d.server.native_host_enabled === false) throw new HttpError(409, "Hosting is turned off in settings.");
  const link = connectedHost(device);
  if (!link)
    throw new HttpError(409, "The computer is offline.");
  return { device, link };
}

/** Why an action can't be used now, for the menu. Undefined when it can. */
function unavailable(d: AuthData, deviceId: string, action: PowerAction) {
  try {
    const { link } = target(d, deviceId);
    return link.power.actions.includes(action) ? undefined : `${LABEL[action]} is unavailable. Check Remote power and the emergency lock on the computer.`;
  } catch (e) {
    return e instanceof HttpError ? e.message : "Unavailable.";
  }
}

function prune(now: number) {
  for (const [id, intent] of intents) if (intent.expires <= now) intents.delete(id);
  for (const [id, times] of recent) {
    const kept = times.filter(t => t > now - WINDOW_MS);
    if (kept.length) recent.set(id, kept); else recent.delete(id);
  }
}

/** Sends one request and waits for the host's answer. The host acts only after it has answered. */
function ask(link: Host, action: PowerAction): Promise<Answer> {
  const id = randomBytes(16).toString("hex");
  return new Promise(resolve => {
    const timer = setTimeout(() => finish({ result: "timeout" }), ANSWER_MS);
    function finish(answer: Answer) {
      if (link.power.pending?.id !== id) return;
      clearTimeout(timer);
      delete link.power.pending;
      resolve(answer);
    }
    link.power.pending = { id, finish };
    try {
      link.socket.send(JSON.stringify({ op: "power", id, action, expiresAt: Date.now() + REQUEST_MS, ttlMs: REQUEST_MS }), err => {
        if (err) finish({ result: "disconnected" });
      });
    } catch {
      finish({ result: "disconnected" });
    }
  });
}

export const powerRoutes: Routes = {
  // What the device menu may offer. Wake has its own route (wake.ts).
  "GET /api/devices/:id/power": async (req, res, params) => {
    const { d } = deviceManager(req, params.id);
    const actions = Object.fromEntries(POWER_ACTIONS.map(a => {
      const reason = unavailable(d, params.id!, a);
      return [a, reason ? { available: false, reason } : { available: true }];
    }));
    send(res, 200, { actions });
  },
  // Opening the confirmation dialog. Nothing reaches the computer yet.
  "POST /api/devices/:id/power/intents": async (req, res, params) => {
    const body = await jsonBody<{ action: string }>(req);
    const { d, token } = deviceManager(req, params.id);
    if (!isAction(body.action)) throw new HttpError(400, "Unknown action.");
    const { link } = target(d, params.id!);
    if (!link.power.actions.includes(body.action)) throw new HttpError(409, `${LABEL[body.action]} isn't allowed on this computer.`);
    const now = Date.now();
    prune(now);
    if (intents.size >= MAX_INTENTS) throw new HttpError(429, "Too many open requests. Try again in a few minutes.");
    const id = randomBytes(16).toString("hex");
    intents.set(id, { session: hashToken(token), deviceId: params.id!, action: body.action, socket: link.socket, credentialHash: link.credentialHash, expires: now + INTENT_MS });
    send(res, 201, { intent: id, action: body.action, expiresAt: new Date(now + INTENT_MS).toISOString() });
  },
  // Confirmed in the dialog: ask the computer and report its answer.
  "POST /api/devices/:id/power": async (req, res, params) => {
    const body = await jsonBody<{ intent: string; action: string; confirm: boolean }>(req);
    const { d, token, person, journal } = deviceManager(req, params.id);
    const ip = clientAddress(req);
    const now = Date.now();
    const key = text(body.intent);
    const intent = intents.get(key);
    // Used up by this request whatever follows, so a confirmation is never replayed.
    intents.delete(key);
    const device = d.devices.find(x => x.id === params.id);
    const audit = (message: string) => activity(journal, person.name, "Power", message, device?.name ?? "", device?.id ?? "", ip, person.id);
    const refuse = (status: number, message: string, reason = message): never => {
      audit(`Power request refused: ${reason}`);
      throw new HttpError(status, message);
    };
    if (!device) return refuse(404, "Device not found.");
    if (body.confirm !== true || !isAction(body.action)) return refuse(400, "Confirm the action in the dialog first.");
    if (!intent || intent.expires <= now || intent.session !== hashToken(token) || intent.deviceId !== device.id || intent.action !== body.action) {
      return refuse(409, "This confirmation expired or was already used. Try again.", "confirmation expired or already used");
    }
    let link: Host;
    try { ({ link } = target(d, device.id)); }
    catch (e) {
      if (e instanceof HttpError) return refuse(e.status, e.message);
      throw e;
    }
    if (link.socket !== intent.socket || link.credentialHash !== intent.credentialHash) return refuse(409, "The computer reconnected. Try again.");
    if (!link.power.actions.includes(body.action)) return refuse(409, `${LABEL[body.action]} isn't allowed on this computer.`);
    if (link.power.pending) return refuse(409, "Another power request is waiting for this computer.");
    prune(now);
    const times = recent.get(device.id) ?? [];
    if (times.length >= PER_DEVICE) return refuse(429, "Too many power requests for this computer. Wait ten minutes.");
    const label = LABEL[body.action];
    try { powerRequested(journal, person.name, label, device.name, device.id, ip); }
    catch { throw new HttpError(503, "The activity log is unavailable. The request was not sent."); }
    recent.set(device.id, [...times, now]);
    const answer = await ask(link, body.action);
    switch (answer.result) {
      case "accepted":
        audit(`${label} accepted by the computer`);
        return send(res, 200, { result: "accepted" });
      case "refused":
        audit(`${label} refused by the computer: ${answer.reason}`);
        throw new HttpError(409, `The computer refused: ${answer.reason}`);
      case "timeout":
        audit(`${label} not answered by the computer`);
        throw new HttpError(504, "The computer didn't acknowledge the request in time.");
      case "disconnected":
        audit(`${label} not answered: the computer disconnected`);
        throw new HttpError(502, "The computer disconnected before it answered.");
    }
  },
};
