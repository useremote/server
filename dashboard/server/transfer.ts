// Relays clipboard text and files between one viewer and its host, checking every message on the way.
// The dashboard stores nothing: text and file bytes pass straight through and are never logged. The activity
// journal records that a transfer happened, with the file name and size, never clipboard contents.
// See packages/shared/transfer.ts for the wire format and limits.
import { WebSocket, type RawData } from "ws";
import {
  CHUNK_BYTES, CLIP_REPLY_MS, CLIPS_PER_MINUTE, FRAME_DOWN, FRAME_UP, MAX_CONTROL_BYTES, OFFER_MS, OFFERS_PER_MINUTE, STALL_MS, WINDOW_BYTES,
  RateLimit, parseMessage, safeName, xidHex, type Abilities, type Message, type Reason,
} from "@remote/shared/transfer";

/** What the session's permissions allow now, or undefined while it may do nothing (ended, awaiting approval). */
export type Allowed = { clipboard: boolean; files: boolean } | undefined;
export type Link = {
  /** The session id, 32 hex digits. */
  id: string;
  viewer: WebSocket;
  host: WebSocket;
  allowed: () => Allowed;
  log: (text: string) => void;
};

type Job = { xid: string; up: boolean; name: string; size: number; running: boolean; finishing: boolean; sent: number; acked: number; touched: number };
const NONE: Abilities = { clipboardIn: false, clipboardOut: false, filesIn: false, filesOut: false };
/** Bytes queued on a socket past which a transfer is cancelled rather than buffered. */
const BACKLOG = 4 * 1024 * 1024;

/**
 * Writes to one socket, one frame at a time, in order. A frame goes out once the previous one reached the
 * operating system, so transfer bytes never pile up in the socket's own buffer ahead of input and video.
 * The queue is bounded by the transfer window.
 */
export class Pipe {
  private socket: WebSocket;
  private queue: { data: string | Buffer; allowed?: () => boolean }[] = [];
  private busy = false;
  /** Bytes this pipe has handed the socket or still holds. */
  backlog = 0;
  /** Bytes handed to the socket and not yet written: the only part that shows in its bufferedAmount. */
  inflight = 0;
  private overflow: () => void;
  constructor(socket: WebSocket, overflow: () => void) { this.socket = socket; this.overflow = overflow; }
  send(data: string | Buffer, allowed?: () => boolean) {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    if (this.queue.length >= 256 || this.backlog + data.length > BACKLOG) { this.clear(); this.overflow(); return; }
    this.queue.push({ data, allowed });
    this.backlog += data.length;
    this.pump();
  }
  clear() { this.backlog -= this.queue.reduce((n, d) => n + d.data.length, 0); this.queue = []; }
  private pump() {
    if (this.busy) return;
    let item = this.queue.shift();
    // The previous write may have stalled through a revocation, cancellation or expiry.
    while (item?.allowed && !item.allowed()) {
      this.backlog -= item.data.length;
      item = this.queue.shift();
    }
    if (!item) return;
    const next = item.data;
    this.busy = true;
    this.inflight = next.length;
    this.socket.send(next, () => {
      this.busy = false;
      this.inflight = 0;
      this.backlog -= next.length;
      if (this.socket.readyState === WebSocket.OPEN) this.pump();
      else this.clear();
    });
  }
}

const size = (bytes: number) => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1024 / 1024).toFixed(1) + " MB";

export class Relay {
  private link: Link;
  private host: Abilities = NONE;
  private shown = "";
  private job?: Job;
  private clipFrom?: number; // deadline of a pending clipboard read
  private clipTo?: number; // deadline of a pending clipboard write
  private clips = new RateLimit(CLIPS_PER_MINUTE);
  private offers = new RateLimit(OFFERS_PER_MINUTE);
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private prefix: Buffer;
  private toHostPipe: Pipe;
  private toViewerPipe: Pipe;

  constructor(link: Link) {
    this.link = link;
    // Only the viewer can fill the host's queue: it is the side that ends. A full viewer queue means the host
    // sent faster than the viewer reads, so the transfer stops and the session stays.
    this.toHostPipe = new Pipe(link.host, () => { this.close(); link.viewer.close(1008, "Transfer queue full"); });
    this.toViewerPipe = new Pipe(link.viewer, () => this.cancel("failed"));
    this.prefix = Buffer.from(link.id, "hex");
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
    link.viewer.once("close", this.end);
    link.host.once("close", this.end);
  }

  private end = () => this.close();

  close() {
    if (this.closed) return;
    this.closed = true;
    this.link.host.off("close", this.end);
    this.link.viewer.off("close", this.end);
    clearInterval(this.timer);
    // The host learns from "stop" that the session ended and drops its part of any transfer.
    this.job = undefined;
    this.toHostPipe.clear();
    this.toViewerPipe.clear();
  }

  /** Transfer bytes in the host socket's own buffer, which the input backlog guard should not count. Bytes still
   * queued here are not in that buffer, so subtracting them would hide an input flood. */
  get hostBacklog() { return this.toHostPipe.inflight; }

  /** What the viewer may do now: the host's switches within the session's permissions. */
  abilities(): Abilities {
    const allowed = this.link.allowed();
    if (!allowed || this.closed) return NONE;
    return { clipboardIn: this.host.clipboardIn && allowed.clipboard, clipboardOut: this.host.clipboardOut && allowed.clipboard,
      filesIn: this.host.filesIn && allowed.files, filesOut: this.host.filesOut && allowed.files };
  }

  private toViewer(msg: Message) {
    const allowed = msg.t === "clip" ? () => this.abilities().clipboardOut
      : msg.t === "offer" ? () => this.job?.xid === msg.xid && this.abilities().filesOut : undefined;
    this.toViewerPipe.send(JSON.stringify({ transfer: msg }), allowed);
  }

  private toHost(msg: Message) {
    const allowed = msg.t === "clip-get" ? () => this.abilities().clipboardOut
      : msg.t === "clip-put" ? () => this.abilities().clipboardIn
      : msg.t === "offer" ? () => this.job?.xid === msg.xid && this.abilities().filesIn : undefined;
    this.toHostPipe.send(JSON.stringify({ op: "transfer", id: this.link.id, msg }), allowed);
  }

  private announce() {
    const now = this.abilities();
    const key = JSON.stringify(now);
    if (key === this.shown) return;
    this.shown = key;
    this.toViewer({ t: "hello", v: 1, ...now });
  }

  private cancel(reason: Reason) {
    const job = this.job;
    if (!job) return;
    this.job = undefined;
    this.toViewer({ t: "cancel", xid: job.xid, reason });
    this.toHost({ t: "cancel", xid: job.xid, reason });
  }

  /** Timeouts, and permissions or switches that changed under a running transfer. */
  tick(now = Date.now()) {
    if (this.closed) return;
    this.announce();
    const can = this.abilities();
    if (this.clipFrom !== undefined && (now > this.clipFrom || !can.clipboardOut)) {
      this.clipFrom = undefined;
      this.toViewer({ t: "error", reason: can.clipboardOut ? "timeout" : "denied" });
    }
    if (this.clipTo !== undefined && now > this.clipTo) {
      this.clipTo = undefined;
      this.toViewer({ t: "error", reason: "timeout" });
    }
    const job = this.job;
    if (!job) return;
    if (!(job.up ? can.filesIn : can.filesOut)) this.cancel("denied");
    else if (now - job.touched > (job.running ? STALL_MS : OFFER_MS)) this.cancel("timeout");
  }

  /** A viewer frame. Returns "invalid" for one the session should end over. */
  fromViewer(data: Buffer, binary: boolean): "ok" | "invalid" {
    if (this.closed) return "ok";
    const now = Date.now();
    if (binary) {
      if (data.length < 10 || data.length > CHUNK_BYTES + 9 || data[0] !== FRAME_UP) return "invalid";
      const job = this.job;
      // Chunks of a transfer that just ended can still be on the way: drop them.
      if (!job?.up || !job.running || job.finishing || xidHex(data.subarray(1, 9)) !== job.xid) return "ok";
      const bytes = data.length - 9;
      if (job.sent + bytes > job.size || job.sent + bytes - job.acked > WINDOW_BYTES) { this.cancel("failed"); return "ok"; }
      if (this.link.host.bufferedAmount > BACKLOG) { this.cancel("failed"); return "ok"; }
      job.sent += bytes;
      job.touched = now;
      this.toHostPipe.send(Buffer.concat([this.prefix, data]), () => this.job === job && this.abilities().filesIn);
      return "ok";
    }
    if (data.length > MAX_CONTROL_BYTES) return "invalid";
    let msg: Message | undefined;
    try { msg = parseMessage(JSON.parse(data.toString()).transfer); } catch { return "invalid"; }
    if (!msg) return "invalid";
    const allowed = this.link.allowed();
    const can = this.abilities();
    const refuse = (permitted: boolean | undefined, xid?: string) => {
      this.toViewer({ t: "error", reason: !allowed ? "unavailable" : permitted ? "disabled" : "denied", ...(xid ? { xid } : {}) });
      return "ok" as const;
    };
    const job = this.job;
    const mine = job && "xid" in msg && msg.xid === job.xid ? job : undefined;
    switch (msg.t) {
      case "clip-put":
        if (!can.clipboardIn) return refuse(allowed?.clipboard);
        if (this.clipTo !== undefined) { this.toViewer({ t: "error", reason: "busy" }); return "ok"; }
        if (!this.clips.take(now)) { this.toViewer({ t: "error", reason: "rate" }); return "ok"; }
        this.clipTo = now + CLIP_REPLY_MS;
        this.toHost(msg);
        return "ok";
      case "clip-get":
        if (!can.clipboardOut) return refuse(allowed?.clipboard);
        if (this.clipFrom !== undefined) { this.toViewer({ t: "error", reason: "busy" }); return "ok"; }
        if (!this.clips.take(now)) { this.toViewer({ t: "error", reason: "rate" }); return "ok"; }
        this.clipFrom = now + CLIP_REPLY_MS;
        this.toHost(msg);
        return "ok";
      case "offer":
        if (!can.filesIn) return refuse(allowed?.files, msg.xid);
        if (job) { this.toViewer({ t: "reject", xid: msg.xid, reason: "busy" }); return "ok"; }
        if (!this.offers.take(now)) { this.toViewer({ t: "reject", xid: msg.xid, reason: "rate" }); return "ok"; }
        this.job = { xid: msg.xid, up: true, name: msg.name, size: msg.size, running: false, finishing: false, sent: 0, acked: 0, touched: now };
        this.toHost(msg);
        return "ok";
      case "done":
        if (!mine?.up || !mine.running || mine.finishing || mine.sent !== mine.size) return "ok";
        mine.finishing = true;
        mine.touched = now;
        this.toHost(msg);
        return "ok";
      case "accept":
        if (!mine || mine.up || mine.running) return "ok";
        mine.running = true;
        mine.touched = now;
        this.toHost(msg);
        return "ok";
      case "reject":
        if (!mine || mine.up || mine.running) return "ok";
        this.job = undefined;
        this.toHost(msg);
        return "ok";
      case "ack":
        if (!mine || mine.up || !mine.running || msg.bytes <= mine.acked || msg.bytes > mine.sent) return "ok";
        mine.acked = msg.bytes;
        mine.touched = now;
        this.toHost(msg);
        return "ok";
      case "complete":
        if (!mine || mine.up || !mine.finishing) return "ok";
        this.job = undefined;
        this.link.log(`File received from computer: ${mine.name} (${size(mine.size)})`);
        this.toHost(msg);
        return "ok";
      case "cancel":
        if (!mine) return "ok";
        this.job = undefined;
        this.toHost({ t: "cancel", xid: mine.xid, reason: "cancelled" });
        return "ok";
      default:
        // hello, clip, clip-done and error come only from the host.
        return "invalid";
    }
  }

  /** A host control message for this session. */
  fromHost(msg: Message) {
    if (this.closed) return;
    const now = Date.now();
    const can = this.abilities();
    const job = this.job;
    const mine = job && "xid" in msg && msg.xid === job.xid ? job : undefined;
    switch (msg.t) {
      case "hello":
        this.host = { clipboardIn: msg.clipboardIn, clipboardOut: msg.clipboardOut, filesIn: msg.filesIn, filesOut: msg.filesOut };
        this.announce();
        this.tick(now);
        return;
      case "clip":
        // Only in answer to a read the viewer asked for, and only while allowed.
        if (this.clipFrom === undefined) return;
        this.clipFrom = undefined;
        if (!can.clipboardOut) return this.toViewer({ t: "error", reason: "denied" });
        this.link.log("Clipboard text copied from computer");
        return this.toViewer(msg);
      case "clip-done":
        if (this.clipTo === undefined) return;
        this.clipTo = undefined;
        this.link.log("Clipboard text sent to computer");
        return this.toViewer(msg);
      case "error":
        if (msg.xid) return;
        if (this.clipFrom === undefined && this.clipTo === undefined) return;
        this.clipFrom = this.clipTo = undefined;
        return this.toViewer(msg);
      case "offer":
        if (!can.filesOut) return this.toHost({ t: "cancel", xid: msg.xid, reason: this.link.allowed()?.files ? "disabled" : "denied" });
        if (job || !this.offers.take(now)) return this.toHost({ t: "cancel", xid: msg.xid, reason: job ? "busy" : "rate" });
        this.job = { xid: msg.xid, up: false, name: msg.name, size: msg.size, running: false, finishing: false, sent: 0, acked: 0, touched: now };
        return this.toViewer(msg);
      case "accept":
        if (!mine?.up || mine.running) return;
        mine.running = true;
        mine.touched = now;
        return this.toViewer(msg);
      case "reject":
        if (!mine?.up || mine.running) return;
        this.job = undefined;
        return this.toViewer(msg);
      case "ack":
        if (!mine?.up || !mine.running || msg.bytes <= mine.acked || msg.bytes > mine.sent) return;
        mine.acked = msg.bytes;
        mine.touched = now;
        return this.toViewer(msg);
      case "done":
        if (!mine || mine.up || !mine.running || mine.finishing || mine.sent !== mine.size) return;
        mine.finishing = true;
        mine.touched = now;
        return this.toViewer(msg);
      case "complete":
        if (!mine?.up || !mine.finishing) return;
        this.job = undefined;
        // The name the viewer offered, checked when the job began. The host's saved name only as a checked extra.
        const saved = typeof msg.name === "string" && msg.name !== mine.name && safeName(msg.name) === msg.name ? ` saved as ${msg.name}` : "";
        this.link.log(`File sent to computer: ${mine.name}${saved} (${size(mine.size)})`);
        return this.toViewer(msg);
      case "cancel":
        if (!mine) return;
        this.job = undefined;
        return this.toViewer(msg);
    }
  }

  /** A host file frame without the session id: `[FRAME_DOWN][xid 8][data]`. */
  fromHostFrame(frame: Buffer) {
    const job = this.job;
    if (this.closed || frame.length < 10 || frame.length > CHUNK_BYTES + 9 || frame[0] !== FRAME_DOWN) return;
    if (!job || job.up || !job.running || job.finishing || xidHex(frame.subarray(1, 9)) !== job.xid) return;
    const bytes = frame.length - 9;
    if (job.sent + bytes > job.size || job.sent + bytes - job.acked > WINDOW_BYTES || this.link.viewer.bufferedAmount > BACKLOG) return this.cancel("failed");
    job.sent += bytes;
    job.touched = Date.now();
    this.toViewerPipe.send(Buffer.from(frame), () => this.job === job && this.abilities().filesOut);
  }
}

// One relay per viewer session, keyed by the session object devices.ts already keeps.
const relays = new WeakMap<object, Relay>();

export function closeRelay(session: object) { relays.get(session)?.close(); relays.delete(session); }

export function openRelay(session: object, link: Link) {
  relays.get(session)?.close();
  const relay = new Relay(link);
  relays.set(session, relay);
  return relay;
}

const asBuffer = (data: RawData) => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

/**
 * A viewer frame, if it belongs to transfers: every binary frame, and text frames that start `{"transfer":`.
 * Returns undefined for anything else, which the caller treats as input.
 */
export function viewerTransfer(session: object, data: RawData, binary: boolean): "ok" | "invalid" | undefined {
  const buffer = asBuffer(data);
  if (!binary && !buffer.subarray(0, 12).equals(Buffer.from('{"transfer":'))) return;
  const relay = relays.get(session);
  if (!relay) return binary ? "invalid" : "ok";
  return relay.fromViewer(buffer, binary);
}

/** A transfer reply belongs only to the stream named by the host. */
export function hostTransfer(session: { id: string } | undefined, message: { id?: unknown; msg?: unknown }) {
  if (!session || message.id !== session.id) return;
  const msg = parseMessage(message.msg);
  if (msg) relays.get(session)?.fromHost(msg);
}

/** Bytes the session's relay has queued for its host, for the input backlog guard. */
export function transferBacklog(session: object) {
  return relays.get(session)?.hostBacklog ?? 0;
}

export function hostTransferFrame(session: object, frame: Buffer) {
  relays.get(session)?.fromHostFrame(frame);
}

/** The largest viewer frame: a full clipboard as JSON, or a file chunk. Input lines keep their own limit. */
export const VIEWER_MAX_PAYLOAD = Math.max(16384, MAX_CONTROL_BYTES, CHUNK_BYTES + 9);
