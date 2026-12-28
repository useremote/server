// The remote terminal on a paired computer. For the device's owner, and whoever was given the terminal permission with
// Control (access.ts); only where the computer allows it.
//
// A terminal needs, at once and for as long as it runs:
// - the person's own, unexpired sign-in session, checked again on every message and four times a second, so signing
//   out, revoking that browser or ending their access ends the terminal;
// - the device's current host connection, with the credential the device is registered with, and hosting on;
// - the computer's own opt-in, which it reports in each health report and turns off under its emergency lock or
//   Disconnect (both also drop the connection), and which the computer checks again itself;
// - a single-use ticket the person's page asked for in a same-origin request, bound to the session, device and host
//   connection, that expires;
// - no other terminal on that computer.
// The dashboard relays bytes and stores none of them. The activity journal records the opening, every refusal and
// why a terminal closed, never what was typed or shown. Wire format and limits: packages/shared/terminal.ts.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  Bucket, closeText, INPUT_BURST_BYTES, INPUT_BYTES_PER_SECOND, IDLE_MS, isCloseReason, LIFETIME_MS, MAX_CLIENT_BYTES, OPEN_MS,
  OUTPUT_CHUNK_BYTES, parseClient, utf8Bytes, type CloseReason,
} from "@remote/shared/terminal";
import { connectedHost, hosts, type Host } from "./host-state.ts";
import { config } from "./config.ts";
import { checkSameOrigin, closeReason, cookies, HttpError, send, type Routes } from "./http.ts";
import { authStamp, hashToken, identity, load, ownerUserId, pendingApproval, recentlyVerified, type AuthData } from "./store.ts";
import { manages, mayEnd } from "./access.ts";
import { accessUntil, mayTerminal, maxAccess } from "./permissions.ts";
import { activity, clientAddress, clientName, terminalAudit } from "./activity.ts";
import { testValue } from "./testing.ts";

/** Close codes the page reads: ended for good, refused, or the computer went away. */
const CLOSED = 4001;
const DENIED = 4003;
const OFFLINE = 4012;
/** Opens per device in ten minutes, refusals recorded one by one per person in ten minutes, and tickets at once. */
const OPENS_PER_DEVICE = 10;
const REFUSALS_LOGGED = 20;
const WINDOW_MS = 600_000;
const MAX_TICKETS = 100;
/** Output queued for a browser past which it is too slow to follow, and input queued for a host. */
const BROWSER_BACKLOG = 1024 * 1024;
const HOST_BACKLOG = 256 * 1024;
const ANSWER_MS = Number(testValue("TERMINAL_ANSWER_MS")) || OPEN_MS;
/** Browser messages of any kind accepted per second once the burst is used: keys, pasted pieces, answers, resizes. */
const MESSAGES_PER_SECOND = 100;
const MESSAGE_BURST = 400;
/** Resizes go on to the computer at most this often; the last size asked for wins. */
const RESIZE_EVERY_MS = 100;

/** `limited`: the computer's capability level (Remote Connect's src/level.rs) is below Administrative, which the terminal needs. */

export type Term = {
  id: string; deviceId: string; device: string; token: string; person: { id: string; name: string }; /** The activity journal's key: the Owner's id. */ journal: string; browser: WebSocket; link: Host;
  ip: string; client: string; started: number; lastInput: number; open: boolean; timer?: NodeJS.Timeout; input: Bucket; ended: boolean;
  messages: Bucket;
  /** The account file and session expiry the last full check saw: until either changes, it still holds. */
  checked: { stamp: string; until: number };
  /** The size the computer has, the one the browser last asked for, and when a resize last went on. */
  size: { cols: number; rows: number }; wanted: { cols: number; rows: number }; resized: number; resizeTimer?: NodeJS.Timeout;
};
type Ticket = { session: string; deviceId: string; socket: WebSocket; expires: number };

const terms = new Map<string, Term>(); // by terminal id
const tickets = new Map<string, Ticket>(); // by ticket
const opens = new Map<string, number[]>(); // ticket times by device id
const refusals = new Map<string, number[]>(); // refusals recorded by person or address

/** The browser side. Exported so devices.ts includes it in its heartbeat and closes it with the server. */
export const terminalServer = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_BYTES });

const recent = (map: Map<string, number[]>, key: string, now: number) => {
  const kept = (map.get(key) ?? []).filter(t => t > now - WINDOW_MS);
  if (kept.length) map.set(key, kept); else map.delete(key);
  return kept;
};

/** Records a refused attempt, at most REFUSALS_LOGGED per person or address in ten minutes, so refusals can't flood it. */
function refused(d: AuthData, who: string, key: string, reason: string, device = "", deviceId = "", ip = "") {
  if (!d.owner) return;
  const now = Date.now();
  const times = recent(refusals, key, now);
  if (times.length >= REFUSALS_LOGGED) return;
  refusals.set(key, [...times, now]);
  activity(d.owner.id, who, "Terminal", `Terminal refused: ${reason}`, device, deviceId, ip);
}

/** Who holds this unexpired session, when they may use a terminal on the device. */
function terminalPerson(d: AuthData, token: string | undefined, deviceId: string | undefined) {
  const person = identity(token, d);
  return token && deviceId && d.owner && person && !pendingApproval(d, token) && mayTerminal(d, token, deviceId) ? person : undefined;
}

/** Why a terminal can't be opened on the device now, or undefined when it can. */
function unavailable(d: AuthData, deviceId: string): { status: number; reason: string } | undefined {
  const device = d.devices.find(x => x.id === deviceId);
  if (!device) return { status: 404, reason: "Device not found." };
  if (d.server.native_host_enabled === false) return { status: 409, reason: "Hosting is turned off in settings." };
  const link = connectedHost(device);
  if (!link)
    return { status: 409, reason: "The computer is offline. It may be turned off, locked or disconnected in Remote Connect on the computer." };
  const level = link.health?.level;
  if (!link.terminalAvailable && (level === "view" || level === "control"))
    return { status: 409, reason: `This computer allows ${level === "view" ? "View only" : "Control"} at most. Change it in Remote Connect on that computer.` };
  if (!link.terminalAvailable) return { status: 409, reason: "The terminal is turned off on the computer. Someone there can allow it in Remote Connect, under Remote terminal." };
}

export function endTerminal(link: Host) {
  if (link.terminal) end(link.terminal, "disconnected");
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function terminalMessage(link: Host, m: { op: string; id?: unknown; data?: unknown; reason?: unknown; detail?: unknown }) {
  const term = link.terminal;
  // Anything about another terminal, or a terminal already ended, is dropped.
  if (!term || term.ended || typeof m.id !== "string" || m.id !== term.id) return;
  switch (m.op) {
    case "terminal-opened":
      if (!term.open && stillAllowed(term, Date.now())) opened(term);
      break;
    case "terminal-output": {
      if (!term.open || typeof m.data !== "string" || m.data.length > Math.ceil(OUTPUT_CHUNK_BYTES / 3) * 4 || !BASE64.test(m.data)) break;
      const bytes = Buffer.from(m.data, "base64");
      if (!bytes.length || bytes.length > OUTPUT_CHUNK_BYTES) break;
      if (!stillAllowed(term, Date.now())) break;
      if (term.browser.bufferedAmount > BROWSER_BACKLOG) { end(term, "error", "the browser couldn't keep up"); break; }
      term.browser.send(bytes, { binary: true });
      break;
    }
    case "terminal-closed":
      end(term, isCloseReason(m.reason) ? m.reason : "error", hostDetail(m.detail), false);
      break;
  }
}

/** The computer's own words for a refusal or error: one short line of its fixed messages, or nothing. */
const hostDetail = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : undefined;

/** The computer confirmed: record it before anything is relayed. A terminal that can't be recorded is closed. */
function opened(term: Term) {
  clearTimeout(term.timer);
  try { terminalAudit(term.journal, term.person.name, "Terminal opened", term.device, term.deviceId, term.ip); }
  catch { return end(term, "error", "the activity log is unavailable"); }
  term.open = true;
  term.started = term.lastInput = Date.now();
  if (term.browser.readyState === WebSocket.OPEN) term.browser.send(JSON.stringify({ t: "status", state: "open" }));
  // A size the browser asked for while the computer was starting the shell.
  resize(term);
}

/** Sends the size the browser last asked for, at most once per RESIZE_EVERY_MS, once the terminal is open. */
function resize(term: Term) {
  if (term.ended || !term.open || term.resizeTimer) return;
  const wait = term.resized + RESIZE_EVERY_MS - Date.now();
  if (wait > 0) {
    term.resizeTimer = setTimeout(() => {
      term.resizeTimer = undefined;
      resize(term);
    }, wait);
    return;
  }
  const { cols, rows } = term.wanted;
  if (cols === term.size.cols && rows === term.size.rows) return;
  if (term.link.socket.readyState !== WebSocket.OPEN) return;
  if (term.link.socket.bufferedAmount > HOST_BACKLOG) return end(term, "error", "the computer couldn't keep up");
  term.size = { cols, rows };
  term.resized = Date.now();
  term.link.socket.send(JSON.stringify({ op: "terminal-resize", id: term.id, cols, rows }));
}

/**
 * Ends a terminal once: tells the computer (unless it told us), closes the browser and records why.
 * `detail` adds to the recorded reason, never anything from the terminal itself.
 */
function end(term: Term, reason: CloseReason, detail?: string, tellHost = true) {
  if (term.ended) return;
  term.ended = true;
  clearTimeout(term.timer);
  clearTimeout(term.resizeTimer);
  terms.delete(term.id);
  if (term.link.terminal === term) delete term.link.terminal;
  if (tellHost && term.link.socket.readyState === WebSocket.OPEN) term.link.socket.send(JSON.stringify({ op: "terminal-close", id: term.id, reason }));
  const words = closeText(reason) + (detail ? `: ${detail}` : "");
  if (term.browser.readyState === WebSocket.OPEN || term.browser.readyState === WebSocket.CONNECTING) {
    const code = reason === "disconnected" || reason === "locked" ? OFFLINE : reason === "refused" || reason === "disabled" ? DENIED : CLOSED;
    // A close reason is limited to 123 bytes.
    term.browser.close(code, closeReason(words));
  }
  const text = term.open ? `Terminal closed: ${words}` : reason === "refused" ? `Terminal ${words}` : `Terminal not opened: ${words}`;
  activity(term.journal, term.person.name, "Terminal", text, term.device, term.deviceId, term.ip);
}

/**
 * Ends every terminal whose session, permission, device, host connection, computer opt-in or time limits no longer hold.
 * devices.ts runs it four times a second and after every request that may change access.
 */
export function revalidateTerminals() {
  const now = Date.now();
  for (const [key, t] of tickets) if (t.expires <= now) tickets.delete(key);
  if (!terms.size) return;
  let d: AuthData;
  try { d = load(); }
  catch {
    for (const term of [...terms.values()]) end(term, "error", "authorization unavailable");
    return;
  }
  for (const term of [...terms.values()]) check(d, term, now);
}

function check(d: AuthData, term: Term, now: number) {
  const device = d.devices.find(x => x.id === term.deviceId);
  if (!device?.credentialHash || device.credentialHash !== term.link.credentialHash || d.server.native_host_enabled === false) return end(term, "removed");
  if (!terminalPerson(d, term.token, term.deviceId)) return end(term, "signed-out");
  live(term, now);
}

/**
 * Whether the terminal may still pass this message, asked for each one in both directions: signing out, a removed
 * permission or access that ends by the clock stops it before anything more gets through. The account file is read
 * again only when it changed or the earliest deadline has come; until then the last full check still holds.
 */
function stillAllowed(term: Term, now: number) {
  const stamp = authStamp();
  if (!stamp || stamp !== term.checked.stamp || now >= term.checked.until) {
    let d: AuthData;
    try { d = load(); } catch { end(term, "error", "authorization unavailable"); return false; }
    term.checked = { stamp, until: Math.min(d.sessions[hashToken(term.token)]?.expiresAt ?? 0, accessUntil(d, term.token, term.deviceId, "user")) };
    check(d, term, now);
    if (now >= term.checked.until) end(term, "signed-out");
  } else live(term, now);
  return !term.ended;
}

/** The checks that don't depend on the account file: the host connection, the computer's opt-in and time limits. */
function live(term: Term, now: number) {
  if (hosts.get(term.deviceId) !== term.link || term.link.socket.readyState !== WebSocket.OPEN) return end(term, "disconnected");
  if (term.open && !term.link.terminalAvailable) return end(term, "disabled");
  if (term.open && now - term.lastInput >= IDLE_MS) return end(term, "idle");
  if (term.open && now - term.started >= LIFETIME_MS) return end(term, "lifetime");
}

/** The browser's terminal socket. Same origin and the person's session, like the viewer endpoint, then a ticket. */
export function terminalUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, reject: (status?: string) => void): boolean {
  const deviceId = /^\/api\/terminal\/([a-f0-9]{32})$/.exec(req.url ?? "")?.[1];
  if (!(req.url ?? "").startsWith("/api/terminal/")) return false;
  checkSameOrigin(req);
  const token = cookies(req)[config.sessionCookie];
  const d = load();
  const ip = clientAddress(req);
  const person = identity(token, d);
  if (!deviceId || !terminalPerson(d, token, deviceId)) {
    if (person) refused(d, person.name, "person " + person.id, "not allowed", d.devices.find(x => x.id === deviceId)?.name ?? "", deviceId ?? "", ip);
    reject();
    return true;
  }
  terminalServer.handleUpgrade(req, socket, head, ws => {
    ws.on("error", () => ws.terminate());
    attach(ws, token!, deviceId, ip, clientName(req.headers["user-agent"]));
  });
  return true;
}

function attach(browser: WebSocket, token: string, deviceId: string, ip: string, client: string) {
  const timeout = setTimeout(() => browser.terminate(), 10_000);
  browser.once("close", () => clearTimeout(timeout));
  browser.once("message", (data, binary) => {
    clearTimeout(timeout);
    let d: AuthData;
    try { d = load(); } catch { return browser.close(1011, "Authorization unavailable"); }
    const owner = terminalPerson(d, token, deviceId);
    if (!owner || !d.owner) return browser.close(DENIED, "Sign in again.");
    const device = d.devices.find(x => x.id === deviceId);
    const first = binary ? undefined : parseClient(data.toString());
    if (first?.t !== "open") return browser.close(DENIED, "Invalid request.");
    const ticket = tickets.get(first.ticket);
    // Used up by this attempt whatever follows, so a ticket is never replayed.
    tickets.delete(first.ticket);
    const link = hosts.get(deviceId);
    const refuse = (reason: string, code = DENIED) => {
      refused(d, owner.name, "person " + owner.id, reason, device?.name ?? "", deviceId, ip);
      browser.close(code, closeReason(reason));
    };
    if (!ticket || ticket.expires <= Date.now() || ticket.session !== hashToken(token) || ticket.deviceId !== deviceId)
      return refuse("This request expired or was already used. Try again.");
    const why = unavailable(d, deviceId);
    if (why) return refuse(why.reason, why.status === 409 && !/^(The terminal is turned off|This computer allows)/.test(why.reason) ? OFFLINE : DENIED);
    if (link!.socket !== ticket.socket) return refuse("The computer reconnected. Try again.", OFFLINE);
    if (link!.terminal) return refuse("A terminal is already open on this computer. End it first.");
    const now = Date.now();
    const term: Term = { id: randomBytes(16).toString("hex"), deviceId, device: device!.name, token, person: { id: owner.id, name: owner.name }, journal: d.owner.id, browser,
      link: link!, ip, client, started: now, lastInput: now, open: false, input: new Bucket(INPUT_BYTES_PER_SECOND, INPUT_BURST_BYTES), ended: false,
      messages: new Bucket(MESSAGES_PER_SECOND, MESSAGE_BURST, now), checked: { stamp: "", until: 0 },
      size: { cols: first.cols, rows: first.rows }, wanted: { cols: first.cols, rows: first.rows }, resized: 0 };
    terms.set(term.id, term);
    link!.terminal = term;
    term.timer = setTimeout(() => end(term, "error", "the computer didn't answer"), ANSWER_MS);
    browser.on("close", () => end(term, "browser"));
    browser.on("message", (raw, isBinary) => {
      if (term.ended) return;
      const at = Date.now();
      if (!term.messages.take(1, at)) return end(term, "error", "too many messages from the browser");
      if (!stillAllowed(term, at)) return;
      const m = isBinary ? undefined : parseClient(raw.toString());
      if (!m || m.t === "open") return end(term, "error", "invalid message from the browser");
      if (m.t === "end") return end(term, "owner");
      // Kept while the computer starts the shell, and sent on when it confirms.
      if (m.t === "resize") {
        term.wanted = { cols: m.cols, rows: m.rows };
        return resize(term);
      }
      if (!term.open) return;
      if (term.link.socket.bufferedAmount > HOST_BACKLOG) return end(term, "error", "the computer couldn't keep up");
      if (!term.input.take(utf8Bytes(m.data))) return end(term, "error", "input limit exceeded");
      // The page's own answers to the shell's queries aren't the owner using the terminal.
      if (!m.auto) term.lastInput = Date.now();
      term.link.socket.send(JSON.stringify({ op: "terminal-input", id: term.id, data: m.data, ...(m.auto ? { auto: true } : {}) }));
    });
    browser.send(JSON.stringify({ t: "status", state: "opening" }));
    link!.socket.send(JSON.stringify({ op: "terminal-open", id: term.id, cols: first.cols, rows: first.rows, owner: owner.name,
      ttlMs: OPEN_MS, expiresAt: now + OPEN_MS }));
  });
}

const notAllowed = () => new HttpError(403, "Your account doesn't include the terminal.");

/** The session of whoever may use a terminal on the device, for a route, or a recorded refusal. */
function owner(req: IncomingMessage, deviceId?: string) {
  const d = load();
  const token = cookies(req)[config.sessionCookie];
  const person = identity(token, d);
  const o = terminalPerson(d, token, deviceId);
  if (!o) {
    if (person && deviceId) refused(d, person.name, "person " + person.id, "not allowed", d.devices.find(x => x.id === deviceId)?.name ?? "", deviceId, clientAddress(req));
    throw notAllowed();
  }
  return { d, token: token!, owner: o };
}

/** The session of anyone who may use a terminal somewhere, for the routes that aren't about one device. */
function anyone(req: IncomingMessage) {
  const d = load();
  const token = cookies(req)[config.sessionCookie];
  const person = identity(token, d);
  if (!person || pendingApproval(d, token) || (person.id !== ownerUserId(d) && !d.devices.some(x => mayTerminal(d, token, x.id)))) throw notAllowed();
  return { d, token: token!, person };
}

const row = (t: Term) => ({ id: t.id, deviceId: t.deviceId, device: t.device, user: t.person.name, userId: t.person.id, client: t.client, ip: t.ip,
  since: new Date(t.started).toISOString(), state: t.open ? "open" : "opening",
  idleEndsAt: new Date(t.lastInput + IDLE_MS).toISOString(), endsAt: new Date(t.started + LIFETIME_MS).toISOString() });

/** Asking for a ticket. Users may call it, so an attempt without the terminal is refused and recorded here. */
const memberTerminalRoutes: Routes = {
  "POST /api/devices/:id/terminal": async (req, res, params) => {
    const { d, token, owner: o } = owner(req, params.id);
    const ip = clientAddress(req);
    const device = d.devices.find(x => x.id === params.id);
    if (!recentlyVerified(d, token)) {
      refused(d, o.name, "person " + o.id, "verification required", device?.name, device?.id, ip);
      return send(res, 403, { reverify: true });
    }
    const why = unavailable(d, params.id!);
    if (why) {
      if (device) refused(d, o.name, "person " + o.id, why.reason, device.name, device.id, ip);
      throw new HttpError(why.status, why.reason);
    }
    const link = hosts.get(params.id!)!;
    if (link.terminal) throw new HttpError(409, "A terminal is already open on this computer. End it first.");
    const now = Date.now();
    revalidateTerminals();
    const times = recent(opens, params.id!, now);
    if (times.length >= OPENS_PER_DEVICE || tickets.size >= MAX_TICKETS) {
      refused(d, o.name, "person " + o.id, "too many requests", device!.name, device!.id, ip);
      throw new HttpError(429, "Too many terminal requests for this computer. Wait ten minutes.");
    }
    opens.set(params.id!, [...times, now]);
    const ticket = randomBytes(16).toString("hex");
    tickets.set(ticket, { session: hashToken(token), deviceId: params.id!, socket: link.socket, expires: now + OPEN_MS });
    send(res, 201, { ticket, expiresAt: new Date(now + OPEN_MS).toISOString() });
  },
};

export const terminalRoutes: Routes = {
  ...memberTerminalRoutes,
  // Whether this person can open a terminal on the device now, and the one open there.
  "GET /api/devices/:id/terminal": async (req, res, params) => {
    const { d } = owner(req, params.id);
    if (!d.devices.some(x => x.id === params.id)) throw new HttpError(404, "Device not found.");
    const why = unavailable(d, params.id!);
    const active = hosts.get(params.id!)?.terminal;
    send(res, 200, { available: !why, reason: why?.reason, limits: { idleMinutes: IDLE_MS / 60_000, hours: LIFETIME_MS / 3_600_000 },
      active: active && !active.ended ? row(active) : undefined });
  },
  // Open terminals on the devices this person can reach, with who has each; the server Owner sees every one. Ending
  // someone else's follows the same rule as ending their session (access.ts mayEnd). Another person's address and client
  // are for the device's managers, as in the sessions list (devices.ts).
  "GET /api/terminals": async (req, res) => {
    const { d, token, person } = anyone(req);
    send(res, 200, [...terms.values()].filter(t => !t.ended && (person.id === ownerUserId(d) || maxAccess(d, token, t.deviceId))).map(t => {
      const details = t.person.id === person.id || manages(d, person.id, t.deviceId);
      return { ...row(t), ...(details ? {} : { client: "", ip: "" }), canEnd: mayEnd(d, person.id, t.person.id, t.deviceId) };
    }));
  },
  "DELETE /api/terminals/:id": async (req, res, params) => {
    const { d, person } = anyone(req);
    const term = terms.get(params.id!);
    if (!term) throw new HttpError(404, "That terminal already ended.");
    if (!mayEnd(d, person.id, term.person.id, term.deviceId)) throw new HttpError(403, "You can't end this person's terminal.");
    end(term, "owner");
    send(res, 204);
  },
};

/** For tests: ids of terminals that are open or opening. */
export const openTerminals = () => [...terms.keys()];
