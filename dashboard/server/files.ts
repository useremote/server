// The file manager: folders on a paired computer, without a stream. Like the terminal (terminal.ts), the dashboard
// relays over the computer's own connection and stores nothing; the computer decides again on every message.
//
// A file manager needs, at once and for as long as it is open:
// - the person's own, unexpired sign-in session, checked again on every message and four times a second;
// - the same access a stream needs for files (access.ts): the device's owner, or a grant that allows files with Control,
//   on a device whose privacy settings allow files and, for anyone but its managers, that doesn't ask for approval per
//   connection (an approval can't be asked without a stream);
// - the device's current host connection, with its registered credential, and hosting on;
// - the computer's own switches, which it reports in each health report (`files.read` for browsing and downloads,
//   `files.write` for uploads and changes) and turns off under its emergency lock;
// - a single-use ticket the page asked for, bound to the session, device and host connection, that expires.
// The activity journal records opening and closing, every upload, download, new folder and rename, and
// every refusal, with names, never file contents. Wire format and limits: packages/shared/files.ts.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  CHUNK_BYTES, FILE_MAX_BYTES, FRAME_UP, IDLE_MS, MAX_BROWSER_FRAME, MAX_REQUEST_BYTES, OPEN_MS, PENDING_MAX,
  REQUEST_MS, SESSIONS_MAX, WINDOW_BYTES, isReason, parseReply, parseRequest, parseRoots, type Reason, type Reply, type Request, type Root, type Where,
} from "@remote/shared/files";
import { OFFER_MS, STALL_MS, xidHex } from "@remote/shared/transfer";
import { Bucket } from "@remote/shared/terminal";
import { connectedHost, hosts, type Host } from "./host-state.ts";
import { config } from "./config.ts";
import { checkSameOrigin, closeReason, cookies, HttpError, send, type Routes } from "./http.ts";
import { authStamp, hashToken, identity, load, type AuthData } from "./store.ts";
import { accessUntil, capabilities, fullAccess, managesDevice, maxAccess, policy } from "./permissions.ts";
import { activity, clientAddress, clientName, filesAudit } from "./activity.ts";
import { Pipe } from "./transfer.ts";
import { testValue } from "./testing.ts";

/** Close codes the page reads: ended, refused, or the computer went away. */
const CLOSED = 4001;
const DENIED = 4003;
const OFFLINE = 4012;
const OPENS_PER_DEVICE = 30;
const REFUSALS_LOGGED = 20;
const WINDOW_MS = 600_000;
const MAX_TICKETS = 100;
const MESSAGES_PER_SECOND = 50;
const MESSAGE_BURST = 200;
/** Bytes queued for a browser past which a download stops. */
const BROWSER_BACKLOG = 4 * 1024 * 1024;
const ANSWER_MS = Number(testValue("FILES_ANSWER_MS")) || OPEN_MS;

type CloseReason = "owner" | "signed-out" | "denied" | "removed" | "disconnected" | "disabled" | "idle" | "error" | "refused";
const CLOSE_TEXT: Record<CloseReason, string> = {
  owner: "closed from the dashboard", "signed-out": "signed out", denied: "access changed", removed: "device removed", disconnected: "the computer disconnected",
  disabled: "file access was turned off on the computer", idle: "no activity for 30 minutes", error: "error", refused: "refused by the computer",
};

export type FileState = { read: boolean; write: boolean; sessions: Set<Sess> };
type Person = { id: string; name: string };
type Job = { xid: string; up: boolean; name: string; label: string; size: number; offered: boolean; running: boolean; finishing: boolean;
  sent: number; acked: number; touched: number };
type Sess = {
  admin: boolean;
  id: string; prefix: Buffer; deviceId: string; device: string; token: string; person: Person; journal: string; browser: WebSocket; link: Host;
  ip: string; client: string; started: number; lastInput: number; open: boolean; ended: boolean; timer?: NodeJS.Timeout;
  roots: Map<string, string>; pending: Map<string, { t: string; label: string; until: number }>; job?: Job; pipe: Pipe; messages: Bucket;
  checked: { stamp: string; until: number };
};
type Ticket = { session: string; deviceId: string; socket: WebSocket; expires: number };

const sessions = new Map<string, Sess>(); // by session id
const tickets = new Map<string, Ticket>();
const opens = new Map<string, number[]>();
const refusals = new Map<string, number[]>();

/** The browser side. devices.ts includes it in its heartbeat and closes it with the server. */
export const filesServer = new WebSocketServer({ noServer: true, maxPayload: Math.max(MAX_REQUEST_BYTES, MAX_BROWSER_FRAME) });

const recent = (map: Map<string, number[]>, key: string, now: number) => {
  const kept = (map.get(key) ?? []).filter(t => t > now - WINDOW_MS);
  if (kept.length) map.set(key, kept); else map.delete(key);
  return kept;
};

/** Records a refused attempt, at most REFUSALS_LOGGED per person in ten minutes. */
function refused(d: AuthData, who: Person, reason: string, device = "", deviceId = "", ip = "") {
  if (!d.owner) return;
  const now = Date.now();
  const key = "person " + who.id;
  const times = recent(refusals, key, now);
  if (times.length >= REFUSALS_LOGGED) return;
  refusals.set(key, [...times, now]);
  activity(d.owner.id, who.name, "Files", `File manager refused: ${reason}`, device, deviceId, ip);
}

type Why = { status: number; reason: string; code: number };

/**
 * Why this account may not use the file manager on the device now, whatever the computer is doing, or undefined when it
 * may. Only what the account file decides: the person, their access, the device's privacy and approval settings.
 */
export function filesDenied(d: AuthData, token: string | undefined, deviceId: string): Why | undefined {
  const person = identity(token, d);
  if (!person) return { status: 401, reason: "Sign in again.", code: DENIED };
  const device = d.devices.find(x => x.id === deviceId);
  const max = maxAccess(d, token, deviceId);
  if (!device || !max) return { status: 404, reason: "Device not found.", code: DENIED };
  if (d.server.native_host_enabled === false) return { status: 409, reason: "Hosting is turned off in settings.", code: DENIED };
  const devicePolicy = policy(d, deviceId);
  if (!devicePolicy.privacy.files) return { status: 403, reason: "File access is turned off for this device in its settings.", code: DENIED };
  // File transfer is its own permission, and it needs Control. Refused here before anything about the computer is said.
  if (!capabilities(d, token, deviceId, max).files)
    return { status: 403, reason: "Your account doesn't include file transfers. They need Control access, and someone who manages this device can allow them.", code: DENIED };
  if (devicePolicy.requireApproval && !managesDevice(d, token, deviceId))
    return { status: 403, reason: "This device asks someone at the computer to approve each connection, so only the people who manage it can open its files.", code: DENIED };
}

/** Why this browser session can't use the file manager on the device now, or undefined when it can. */
function unavailable(d: AuthData, token: string | undefined, deviceId: string): Why | undefined {
  const denied = filesDenied(d, token, deviceId);
  if (denied) return denied;
  const device = d.devices.find(x => x.id === deviceId);
  if (!device) return { status: 404, reason: "Device not found.", code: DENIED };
  const link = connectedHost(device);
  if (!link)
    return { status: 409, reason: "The computer is offline. It may be turned off, locked or disconnected in Remote Connect on the computer.", code: OFFLINE };
  // The computer's own input switch limits every session to viewing, and that never includes files, whatever the account allows.
  if (!fullAccess(d, token, deviceId) && !link.health?.restrictedFiles)
    return { status: 403, reason: "Update Remote Connect on this computer to allow User file access.", code: DENIED };
  if (link.health?.localAllow?.input === false)
    return { status: 403, reason: "The computer only allows viewing, which doesn't include files.", code: DENIED };
  if (!link.files.read && !link.files.write)
    return { status: 409, reason: "File access is turned off on the computer. Someone there can turn it on in Remote Connect, under Clipboard and files.", code: DENIED };
}

export function endFiles(files: FileState) {
  for (const s of [...files.sessions]) end(s, "disconnected");
}

export function filesHealth(files: FileState, value: unknown) {
  const switches = value as { read?: unknown; write?: unknown } | undefined;
  files.read = switches?.read === true;
  files.write = switches?.write === true;
  if (!files.read && !files.write) for (const s of [...files.sessions]) if (s.open) end(s, "disabled");
}

export function filesMessage(link: Host, m: { op: string; id?: unknown; roots?: unknown; reason?: unknown; detail?: unknown; msg?: unknown }) {
  const s = typeof m.id === "string" ? sessions.get(m.id) : undefined;
  if (!s || s.ended || s.link !== link) return;
  if (!stillAllowed(s, Date.now())) return;
  switch (m.op) {
    case "files-opened": {
      const roots = parseRoots(m.roots);
      if (!s.open && roots) opened(s, roots);
      else if (!s.open) end(s, "error", "the computer sent an invalid answer");
      break;
    }
    case "files-closed":
      // The computer's own words when it gives them: one short line of its fixed messages.
      end(s, "refused", typeof m.detail === "string" && m.detail.trim() && m.detail.length <= 120 && !/[\u0000-\u001f\u007f]/.test(m.detail)
        ? m.detail.trim() : isReason(m.reason) ? m.reason : undefined, false);
      break;
    case "files": {
      const reply = parseReply(m.msg);
      if (s.open && reply) fromHost(s, reply);
      break;
    }
  }
}

/** A host binary frame `[session 16][FRAME_DOWN][xid 8][data]`. */
export function filesFrame(link: Host, frame: Buffer) {
  const s = sessions.get(frame.subarray(0, 16).toString("hex"));
  const job = s?.job;
  if (!s || s.link !== link || s.ended || !s.open || !job || job.up || !job.running || job.finishing) return;
  if (!stillAllowed(s, Date.now())) return;
  const chunk = frame.subarray(16);
  if (chunk.length < 10 || chunk.length > CHUNK_BYTES + 9 || xidHex(chunk.subarray(1, 9)) !== job.xid) return;
  const bytes = chunk.length - 9;
  if (!link.files.read || job.sent + bytes > job.size || job.sent + bytes - job.acked > WINDOW_BYTES) return cancel(s, "failed");
  if (s.browser.bufferedAmount > BROWSER_BACKLOG) return cancel(s, "failed");
  job.sent += bytes;
  job.touched = Date.now();
  s.browser.send(Buffer.from(chunk), { binary: true });
}

const toBrowser = (s: Sess, msg: object) => { if (s.browser.readyState === WebSocket.OPEN) s.browser.send(JSON.stringify(msg)); };
const toHost = (s: Sess, msg: object) => s.pipe.send(JSON.stringify({ op: "files", id: s.id, msg }), () => !s.ended);
const audit = (s: Sess, text: string) => activity(s.journal, s.person.name, "Files", text, s.device, s.deviceId, s.ip);

/** Where something is, for the journal and the page: the root's name and folders, with Windows separators. */
const place = (s: Sess, at: Where, name?: string) => [s.roots.get(at.root) ?? at.root, ...at.path, ...(name ? [name] : [])].join("\\");

/** The computer confirmed: record it before anything is relayed. A file manager that can't be recorded is closed. */
function opened(s: Sess, roots: Root[]) {
  clearTimeout(s.timer);
  try { filesAudit(s.journal, s.person.name, "File manager opened", s.device, s.deviceId, s.ip); }
  catch { return end(s, "error", "the activity log is unavailable"); }
  s.open = true;
  s.started = s.lastInput = Date.now();
  s.roots = new Map(roots.map(r => [r.id, r.name]));
  toBrowser(s, { t: "ready", roots, read: s.link.files.read, write: s.link.files.write });
}

function cancel(s: Sess, reason: Reason) {
  const job = s.job;
  if (!job) return;
  s.job = undefined;
  toBrowser(s, { t: "cancel", xid: job.xid, reason });
  toHost(s, { t: "cancel", xid: job.xid });
  if (reason !== "cancelled") audit(s, `${job.up ? "Upload" : "Download"} stopped: ${job.label} (${reason})`);
}

/** A message from the computer for this session. */
function fromHost(s: Sess, msg: Reply) {
  const now = Date.now();
  const job = s.job;
  const mine = job && "xid" in msg && msg.xid === job.xid ? job : undefined;
  switch (msg.t) {
    case "ready": return;
    case "listing": {
      const asked = s.pending.get(msg.rid);
      if (asked?.t !== "list") return;
      s.pending.delete(msg.rid);
      return toBrowser(s, msg);
    }
    case "ok": {
      const asked = s.pending.get(msg.rid);
      if (!asked || asked.t === "list") return;
      s.pending.delete(msg.rid);
      audit(s, asked.label);
      return toBrowser(s, msg);
    }
    case "error":
      if (msg.rid) {
        const asked = s.pending.get(msg.rid);
        if (!asked) return;
        s.pending.delete(msg.rid);
        if (asked.t !== "list") audit(s, `Refused by the computer: ${asked.label} (${msg.reason})`);
        return toBrowser(s, { t: "error", rid: msg.rid, reason: msg.reason });
      }
      if (mine) {
        s.job = undefined;
        audit(s, `Refused by the computer: ${mine.up ? "upload" : "download"} of ${mine.label} (${msg.reason})`);
        return toBrowser(s, { t: "error", xid: mine.xid, reason: msg.reason });
      }
      return;
    case "offer":
      if (!mine || mine.up || mine.offered || msg.size > FILE_MAX_BYTES) return;
      mine.offered = true;
      mine.size = msg.size;
      mine.touched = now;
      return toBrowser(s, msg);
    case "accept":
      if (!mine?.up || mine.running) return;
      mine.running = true;
      mine.touched = now;
      return toBrowser(s, msg);
    case "ack":
      if (!mine?.up || !mine.running || msg.bytes <= mine.acked || msg.bytes > mine.sent) return;
      mine.acked = msg.bytes;
      mine.touched = now;
      return toBrowser(s, msg);
    case "done":
      if (!mine || mine.up || !mine.running || mine.finishing || mine.sent !== mine.size) return;
      mine.finishing = true;
      mine.touched = now;
      return toBrowser(s, msg);
    case "complete": {
      if (!mine?.up || !mine.finishing) return;
      s.job = undefined;
      const saved = msg.name !== mine.name ? ` (saved as ${msg.name})` : "";
      audit(s, `Uploaded ${mine.label}${saved}, ${size(mine.size)}`);
      return toBrowser(s, msg);
    }
    case "cancel":
      if (!mine) return;
      s.job = undefined;
      audit(s, `${mine.up ? "Upload" : "Download"} stopped by the computer: ${mine.label} (${msg.reason})`);
      return toBrowser(s, msg);
  }
}

const size = (bytes: number) => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1024 / 1024).toFixed(1) + " MB";

/** A browser message once the file manager is open. Returns false for one the session should end over. */
function fromBrowser(s: Sess, msg: Request): boolean {
  const now = Date.now();
  const job = s.job;
  const mine = job && "xid" in msg && msg.xid === job.xid ? job : undefined;
  const ask = (rid: string, t: string, label: string, allowed: boolean) => {
    if (!allowed) return toBrowser(s, { t: "error", rid, reason: "disabled" });
    if (s.pending.size >= PENDING_MAX || s.pending.has(rid)) return toBrowser(s, { t: "error", rid, reason: "busy" });
    s.pending.set(rid, { t, label, until: now + REQUEST_MS });
    toHost(s, msg);
  };
  switch (msg.t) {
    case "open": return false;
    case "end": end(s, "owner"); return true;
    case "list": ask(msg.rid, "list", "", s.link.files.read); return true;
    case "mkdir": ask(msg.rid, "mkdir", `New folder ${place(s, msg, msg.name)}`, s.link.files.write); return true;
    case "rename": ask(msg.rid, "rename", `Renamed ${place(s, msg, msg.name)} to ${msg.to}`, s.link.files.write); return true;
    case "get":
    case "put": {
      const up = msg.t === "put";
      if (!(up ? s.link.files.write : s.link.files.read)) { toBrowser(s, { t: "error", xid: msg.xid, reason: "disabled" }); return true; }
      if (job) { toBrowser(s, { t: "error", xid: msg.xid, reason: "busy" }); return true; }
      s.job = { xid: msg.xid, up, name: msg.name, label: place(s, msg, msg.name), size: up ? msg.size : 0, offered: up, running: false,
        finishing: false, sent: 0, acked: 0, touched: now };
      toHost(s, msg);
      return true;
    }
    case "accept":
      if (!mine || mine.up || !mine.offered || mine.running) return true;
      mine.running = true;
      mine.touched = now;
      toHost(s, msg);
      return true;
    case "ack":
      if (!mine || mine.up || !mine.running || msg.bytes <= mine.acked || msg.bytes > mine.sent) return true;
      mine.acked = msg.bytes;
      mine.touched = now;
      toHost(s, msg);
      return true;
    case "done":
      if (!mine?.up || !mine.running || mine.finishing || mine.sent !== mine.size) return true;
      mine.finishing = true;
      mine.touched = now;
      toHost(s, msg);
      return true;
    case "complete":
      if (!mine || mine.up || !mine.finishing) return true;
      s.job = undefined;
      audit(s, `Downloaded ${mine.label}, ${size(mine.size)}`);
      toHost(s, msg);
      return true;
    case "cancel":
      if (!mine) return true;
      s.job = undefined;
      toHost(s, { t: "cancel", xid: mine.xid });
      return true;
  }
}

/** An upload chunk from the browser: `[FRAME_UP][xid 8][data]`. Returns false for one the session should end over. */
function chunkFromBrowser(s: Sess, data: Buffer): boolean {
  if (data.length < 10 || data.length > CHUNK_BYTES + 9 || data[0] !== FRAME_UP) return false;
  const job = s.job;
  // Chunks of a transfer that just ended can still be on the way: drop them.
  if (!job?.up || !job.running || job.finishing || xidHex(data.subarray(1, 9)) !== job.xid) return true;
  const bytes = data.length - 9;
  if (!s.link.files.write || job.sent + bytes > job.size || job.sent + bytes - job.acked > WINDOW_BYTES) { cancel(s, "failed"); return true; }
  job.sent += bytes;
  job.touched = Date.now();
  s.pipe.send(Buffer.concat([s.prefix, data]), () => s.job === job && s.link.files.write);
  return true;
}

/** Ends a file manager once: tells the computer (unless it told us), closes the browser and records why. */
function end(s: Sess, reason: CloseReason, detail?: string, tellHost = true) {
  if (s.ended) return;
  s.ended = true;
  clearTimeout(s.timer);
  sessions.delete(s.id);
  s.link.files.sessions.delete(s);
  s.pipe.clear();
  if (tellHost && s.link.socket.readyState === WebSocket.OPEN) s.link.socket.send(JSON.stringify({ op: "files-close", id: s.id }));
  const words = CLOSE_TEXT[reason] + (detail ? `: ${detail}` : "");
  if (s.browser.readyState === WebSocket.OPEN || s.browser.readyState === WebSocket.CONNECTING) {
    const code = reason === "disconnected" ? OFFLINE : reason === "refused" || reason === "disabled" || reason === "denied" ? DENIED : CLOSED;
    s.browser.close(code, closeReason(words));
  }
  if (s.job) audit(s, `${s.job.up ? "Upload" : "Download"} stopped: ${s.job.label} (the file manager closed)`);
  audit(s, s.open ? `File manager closed: ${words}` : `File manager not opened: ${words}`);
}

/**
 * Ends every file manager whose session, access, device, host connection or computer switches no longer hold, and
 * times out requests and transfers. devices.ts runs it four times a second and after every request that may change access.
 */
export function revalidateFiles() {
  const now = Date.now();
  for (const [key, t] of tickets) if (t.expires <= now) tickets.delete(key);
  if (!sessions.size) return;
  let d: AuthData;
  try { d = load(); }
  catch {
    for (const s of [...sessions.values()]) end(s, "error", "authorization unavailable");
    return;
  }
  for (const s of [...sessions.values()]) check(d, s, now);
}

// Both directions, including binary transfers. A grant can expire without a file write.
function stillAllowed(s: Sess, now: number) {
  const stamp = authStamp();
  if (!stamp || stamp !== s.checked.stamp || now >= s.checked.until) {
    let d: AuthData;
    try { d = load(); } catch { end(s, "error", "authorization unavailable"); return false; }
    s.checked = { stamp, until: Math.min(d.sessions[hashToken(s.token)]?.expiresAt ?? 0, accessUntil(d, s.token, s.deviceId, "user")) };
    check(d, s, now);
    if (now >= s.checked.until) end(s, "signed-out");
  } else live(s, now);
  return !s.ended;
}

function check(d: AuthData, s: Sess, now: number) {
  const why = unavailable(d, s.token, s.deviceId);
  // The computer opened this one with or without the User's limits, so a change needs a new one.
  if (!why && s.admin !== fullAccess(d, s.token, s.deviceId)) return end(s, "denied");
  if (why) return end(s, why.status === 401 ? "signed-out" : why.status === 404 ? "removed" : why.code === OFFLINE ? "disconnected" : "denied", why.status === 401 || why.status === 404 ? undefined : why.reason);
  live(s, now);
}

/** What doesn't depend on the account file: the connection, idle time, waiting requests and transfers. */
function live(s: Sess, now: number) {
  if (hosts.get(s.deviceId) !== s.link || s.link.socket.readyState !== WebSocket.OPEN) return end(s, "disconnected");
  if (!s.open) return;
  if (now - s.lastInput >= IDLE_MS) return end(s, "idle");
  for (const [rid, asked] of s.pending) {
    if (asked.until > now) continue;
    s.pending.delete(rid);
    toBrowser(s, { t: "error", rid, reason: "timeout" });
  }
  const job = s.job;
  if (job && !(job.up ? s.link.files.write : s.link.files.read)) cancel(s, "disabled");
  else if (job && now - job.touched > (job.running ? STALL_MS : OFFER_MS)) cancel(s, "timeout");
}

/** The browser's socket. Same origin and a signed-in session, then a ticket. */
export function filesUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, reject: (status?: string) => void): boolean {
  if (!(req.url ?? "").startsWith("/api/files/")) return false;
  const deviceId = /^\/api\/files\/([a-f0-9]{32})$/.exec(req.url ?? "")?.[1];
  checkSameOrigin(req);
  const token = cookies(req)[config.sessionCookie];
  const d = load();
  if (!deviceId || !identity(token, d)) {
    reject();
    return true;
  }
  filesServer.handleUpgrade(req, socket, head, ws => {
    ws.on("error", () => ws.terminate());
    attach(ws, token!, deviceId, clientAddress(req), clientName(req.headers["user-agent"]));
  });
  return true;
}

const asBuffer = (data: RawData) => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

function attach(browser: WebSocket, token: string, deviceId: string, ip: string, client: string) {
  const timeout = setTimeout(() => browser.terminate(), 10_000);
  browser.once("close", () => clearTimeout(timeout));
  browser.once("message", (data, binary) => {
    clearTimeout(timeout);
    let d: AuthData;
    try { d = load(); } catch { return browser.close(1011, "Authorization unavailable"); }
    const person = identity(token, d);
    if (!person || !d.owner) return browser.close(DENIED, "Sign in again.");
    const device = d.devices.find(x => x.id === deviceId);
    const first = binary ? undefined : (() => { try { return parseRequest(JSON.parse(asBuffer(data).toString())); } catch { return undefined; } })();
    if (first?.t !== "open") return browser.close(DENIED, "Invalid request.");
    const ticket = tickets.get(first.ticket);
    // Used up by this attempt whatever follows, so a ticket is never replayed.
    tickets.delete(first.ticket);
    const refuse = (reason: string, code = DENIED) => {
      refused(d, person, reason, device?.name ?? "", deviceId, ip);
      browser.close(code, closeReason(reason));
    };
    if (!ticket || ticket.expires <= Date.now() || ticket.session !== hashToken(token) || ticket.deviceId !== deviceId)
      return refuse("This request expired or was already used. Try again.");
    const why = unavailable(d, token, deviceId);
    if (why) return refuse(why.reason, why.code);
    const link = hosts.get(deviceId)!;
    if (link.socket !== ticket.socket) return refuse("The computer reconnected. Try again.", OFFLINE);
    if (link.files.sessions.size >= SESSIONS_MAX) return refuse("Too many file managers are open on this computer. Close one first.");
    const now = Date.now();
    const id = randomBytes(16).toString("hex");
    const s: Sess = { admin: fullAccess(d, token, deviceId), id, prefix: Buffer.from(id, "hex"), deviceId, device: device!.name, token, person: { id: person.id, name: person.name },
      journal: d.owner.id, browser, link, ip, client, started: now, lastInput: now, open: false, ended: false, roots: new Map(), pending: new Map(),
      pipe: undefined as unknown as Pipe, messages: new Bucket(MESSAGES_PER_SECOND, MESSAGE_BURST, now), checked: { stamp: "", until: 0 } };
    s.pipe = new Pipe(link.socket, () => end(s, "error", "the computer couldn't keep up"));
    sessions.set(id, s);
    link.files.sessions.add(s);
    s.timer = setTimeout(() => end(s, "error", "the computer didn't answer"), ANSWER_MS);
    browser.on("close", () => end(s, "owner"));
    browser.on("message", (raw, isBinary) => {
      if (s.ended) return;
      const at = Date.now();
      if (!s.messages.take(1, at)) return end(s, "error", "too many messages from the browser");
      if (!stillAllowed(s, at) || !s.open) return;
      s.lastInput = at;
      const buffer = asBuffer(raw);
      if (isBinary) {
        if (!chunkFromBrowser(s, buffer)) end(s, "error", "invalid data from the browser");
        return;
      }
      let msg: Request | undefined;
      try { msg = buffer.length <= MAX_REQUEST_BYTES ? parseRequest(JSON.parse(buffer.toString())) : undefined; } catch { msg = undefined; }
      if (!msg || !fromBrowser(s, msg)) end(s, "error", "invalid message from the browser");
    });
    link.socket.send(JSON.stringify({ op: "files-open", id, admin: s.admin, user: person.name, ttlMs: OPEN_MS, expiresAt: now + OPEN_MS }));
  });
}

/** The person's session for a route, or a recorded refusal. */
function caller(req: IncomingMessage) {
  const d = load();
  const token = cookies(req)[config.sessionCookie];
  const person = identity(token, d);
  if (!person) throw new HttpError(401, "Sign in to Remote first.");
  return { d, token: token!, person };
}

export const filesRoutes: Routes = {
  // Whether this session can open the file manager on the device now, and what the computer allows.
  "GET /api/devices/:id/files": async (req, res, params) => {
    const { d, token } = caller(req);
    const why = unavailable(d, token, params.id!);
    if (why?.status === 404) throw new HttpError(404, why.reason);
    const link = hosts.get(params.id!);
    send(res, 200, { available: !why, reason: why?.reason, read: !why && !!link?.files.read, write: !why && !!link?.files.write, maxBytes: FILE_MAX_BYTES });
  },
  "POST /api/devices/:id/files": async (req, res, params) => {
    const { d, token, person } = caller(req);
    const ip = clientAddress(req);
    const device = d.devices.find(x => x.id === params.id);
    const why = unavailable(d, token, params.id!);
    if (why) {
      if (device && why.status !== 404) refused(d, person, why.reason, device.name, device.id, ip);
      throw new HttpError(why.status, why.reason);
    }
    const now = Date.now();
    revalidateFiles();
    const times = recent(opens, params.id!, now);
    if (times.length >= OPENS_PER_DEVICE || tickets.size >= MAX_TICKETS) {
      refused(d, person, "too many requests", device!.name, device!.id, ip);
      throw new HttpError(429, "Too many file manager requests for this computer. Wait ten minutes.");
    }
    opens.set(params.id!, [...times, now]);
    const ticket = randomBytes(16).toString("hex");
    tickets.set(ticket, { session: hashToken(token), deviceId: params.id!, socket: hosts.get(params.id!)!.socket, expires: now + OPEN_MS });
    send(res, 201, { ticket, expiresAt: new Date(now + OPEN_MS).toISOString() });
  },
};

/** For tests: ids of file managers that are open or opening. */
export const openFileManagers = () => [...sessions.keys()];
