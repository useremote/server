// The page's side of the file manager (server/files.ts, Remote Connect's src/files.rs). One socket per open page; one
// transfer at a time. Downloads are saved as opaque data under the computer's name for them and never opened.
// Wire format: packages/shared/files.ts.
import {
  CHUNK_BYTES, FILE_MAX_BYTES, FRAME_DOWN, FRAME_UP, WINDOW_BYTES, parseReply, validSegment, type Conflict, type Entry, type Reason, type Reply, type Root, type Where,
} from "@remote/shared/files";
import { newXid, safeName, xidBytes, xidHex } from "@remote/shared/transfer";

export type { Conflict, Entry, Reason, Root, Where };
export { validSegment };

/** The name a file from this device is offered under: its own when Windows can take it, otherwise a cleaned one. */
export const uploadName = (name: string) => (validSegment(name) ? name : safeName(name));
export type Transfer = { xid: string; up: boolean; name: string; size: number; bytes: number; phase: "waiting" | "running" | "finishing" };
export type Outcome = { ok: true; name: string } | { ok: false; reason: Reason };

/** Receivers acknowledge at least this often. */
const ACK_EVERY = 256 * 1024;
/** Browser-side queue past which the sender waits. */
const SOCKET_HIGH = 512 * 1024;

type Job = Transfer & { file?: File; sent: number; parts: Uint8Array[]; acknowledged: number; hash?: Promise<string | undefined>; done: (o: Outcome) => void };
type Callbacks = {
  ready: (roots: Root[], read: boolean, write: boolean) => void;
  closed: (reason: string) => void;
  transfer: (t: Transfer | undefined) => void;
};

/** SHA-256 of the data as hex, where the page can compute it (a secure context). */
async function sha256(data: Blob): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return;
  const digest = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

/** Downloads as opaque data under the checked name. The browser decides where it goes, and nothing opens it. */
function save(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export class FileConnection {
  private socket: WebSocket;
  private on: Callbacks;
  private requests = new Map<string, (reply: Reply) => void>();
  private next = 0;
  private job?: Job;
  private pumping = false;
  private ended = false;

  constructor(deviceId: string, ticket: string, on: Callbacks) {
    this.on = on;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/files/${deviceId}`);
    ws.binaryType = "arraybuffer";
    this.socket = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: "open", ticket }));
    ws.onmessage = e => (typeof e.data === "string" ? this.text(e.data) : this.frame(new Uint8Array(e.data as ArrayBuffer)));
    ws.onclose = e => {
      this.ended = true;
      for (const answer of this.requests.values()) answer({ t: "error", reason: "unavailable" });
      this.requests.clear();
      this.finish({ ok: false, reason: "unavailable" });
      const reason = e.reason ? e.reason[0]!.toUpperCase() + e.reason.slice(1) : e.code === 1006 ? "The connection to the dashboard was lost." : "The file manager closed.";
      on.closed(/[.!?]$/.test(reason) ? reason : reason + ".");
    };
  }

  close() {
    if (this.ended) return;
    if (this.socket.readyState === WebSocket.OPEN) this.send({ t: "end" });
    this.socket.close(1000, "Left the page");
  }

  private send(msg: object) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(msg));
  }

  private text(raw: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    const ready = parsed as { t?: unknown; roots?: Root[]; read?: unknown; write?: unknown };
    if (ready?.t === "ready" && Array.isArray(ready.roots)) return this.on.ready(ready.roots, ready.read === true, ready.write === true);
    const msg = parseReply(parsed);
    if (!msg) return;
    if ("rid" in msg && msg.rid) {
      const answer = this.requests.get(msg.rid);
      this.requests.delete(msg.rid);
      return answer?.(msg);
    }
    this.transferMessage(msg);
  }

  /** A folder request. Resolves with the computer's answer, or an error when it can't be asked. */
  private ask(msg: { t: "list" | "mkdir" | "rename"; name?: string; to?: string } & Where): Promise<Reply> {
    if (this.ended) return Promise.resolve({ t: "error", reason: "unavailable" });
    const rid = (++this.next).toString(36);
    return new Promise(resolve => {
      this.requests.set(rid, resolve);
      this.send({ ...msg, rid });
    });
  }

  async list(at: Where): Promise<{ entries: Entry[]; truncated: boolean } | Reason> {
    const reply = await this.ask({ t: "list", ...at });
    return reply.t === "listing" ? { entries: reply.entries, truncated: reply.truncated } : reply.t === "error" ? reply.reason : "failed";
  }

  private async change(msg: Parameters<FileConnection["ask"]>[0]): Promise<Reason | undefined> {
    const reply = await this.ask(msg);
    return reply.t === "ok" ? undefined : reply.t === "error" ? reply.reason : "failed";
  }

  mkdir(at: Where, name: string) { return this.change({ t: "mkdir", name, ...at }); }
  rename(at: Where, name: string, to: string) { return this.change({ t: "rename", name, to, ...at }); }

  private begin(job: Omit<Job, "done">): Promise<Outcome> {
    if (this.ended) return Promise.resolve({ ok: false, reason: "unavailable" });
    if (this.job) return Promise.resolve({ ok: false, reason: "busy" });
    return new Promise(done => {
      this.job = { ...job, done };
      this.on.transfer(this.view());
    });
  }

  private view(): Transfer | undefined {
    const j = this.job;
    return j && { xid: j.xid, up: j.up, name: j.name, size: j.size, bytes: j.bytes, phase: j.phase };
  }

  private finish(outcome: Outcome) {
    const job = this.job;
    if (!job) return;
    this.job = undefined;
    this.on.transfer(undefined);
    job.done(outcome);
  }

  /** Sends a file to the folder. `conflict` is what to do when its name is taken there. */
  upload(at: Where, file: File, conflict: Conflict = "fail"): Promise<Outcome> {
    if (file.size > FILE_MAX_BYTES) return Promise.resolve({ ok: false, reason: "too-large" });
    const name = uploadName(file.name);
    if (!validSegment(name)) return Promise.resolve({ ok: false, reason: "invalid" });
    const xid = newXid();
    const started = this.begin({ xid, up: true, name, size: file.size, bytes: 0, phase: "waiting", file, sent: 0, parts: [], acknowledged: 0,
      hash: sha256(file).catch(() => undefined) });
    this.send({ t: "put", xid, name, size: file.size, conflict, ...at });
    return started;
  }

  /** Downloads a file from the folder to this device. */
  download(at: Where, name: string): Promise<Outcome> {
    const xid = newXid();
    const started = this.begin({ xid, up: false, name, size: 0, bytes: 0, phase: "waiting", sent: 0, parts: [], acknowledged: 0 });
    this.send({ t: "get", xid, name, ...at });
    return started;
  }

  cancel() {
    const job = this.job;
    if (!job) return;
    this.send({ t: "cancel", xid: job.xid });
    this.finish({ ok: false, reason: "cancelled" });
  }

  private update(changes: Partial<Job>) {
    if (!this.job) return;
    Object.assign(this.job, changes);
    this.on.transfer(this.view());
  }

  private transferMessage(msg: Reply) {
    const job = this.job;
    if (!job || !("xid" in msg) || msg.xid !== job.xid) return;
    switch (msg.t) {
      case "error": case "cancel": return this.finish({ ok: false, reason: msg.reason });
      case "accept":
        if (!job.up || job.phase !== "waiting") return;
        this.update({ phase: "running" });
        return void this.pump();
      case "ack":
        if (!job.up || msg.bytes < job.bytes || msg.bytes > job.sent) return;
        this.update({ bytes: msg.bytes });
        return void this.pump();
      case "complete":
        if (!job.up || job.phase !== "finishing") return;
        return this.finish({ ok: true, name: msg.name });
      case "offer":
        if (job.up || job.phase !== "waiting") return;
        this.update({ size: msg.size, name: msg.name, phase: "running" });
        return this.send({ t: "accept", xid: job.xid });
      case "done":
        if (job.up || job.phase !== "running") return;
        return void this.received(job, msg.sha256);
    }
  }

  private async received(job: Job, expected: string) {
    if (job.bytes !== job.size) {
      this.send({ t: "cancel", xid: job.xid });
      return this.finish({ ok: false, reason: "failed" });
    }
    this.update({ phase: "finishing" });
    const blob = new Blob(job.parts as BlobPart[], { type: "application/octet-stream" });
    const actual = await sha256(blob).catch(() => undefined);
    if (this.job !== job) return;
    if (actual !== undefined && actual !== expected) {
      this.send({ t: "cancel", xid: job.xid });
      return this.finish({ ok: false, reason: "checksum" });
    }
    save(job.name, blob);
    this.send({ t: "complete", xid: job.xid });
    this.finish({ ok: true, name: job.name });
  }

  /** A download chunk: `[FRAME_DOWN][xid 8][data]`. */
  private frame(frame: Uint8Array) {
    const job = this.job;
    if (!job || job.up || job.phase !== "running" || frame[0] !== FRAME_DOWN || xidHex(frame.subarray(1, 9)) !== job.xid) return;
    const data = frame.slice(9);
    const bytes = job.bytes + data.byteLength;
    if (!data.byteLength || data.byteLength > CHUNK_BYTES || bytes > job.size) {
      this.send({ t: "cancel", xid: job.xid });
      return this.finish({ ok: false, reason: "failed" });
    }
    job.parts.push(data);
    this.update({ bytes });
    if (bytes - job.acknowledged >= ACK_EVERY || bytes === job.size) {
      job.acknowledged = bytes;
      this.send({ t: "ack", xid: job.xid, bytes });
    }
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const job = this.job;
        if (!job?.up || job.phase !== "running" || !job.file || this.ended) return;
        if (job.sent >= job.size) {
          this.update({ phase: "finishing" });
          const hash = await job.hash;
          if (this.job !== job) return;
          return this.send(hash ? { t: "done", xid: job.xid, sha256: hash } : { t: "done", xid: job.xid });
        }
        const length = Math.min(CHUNK_BYTES, job.size - job.sent);
        if (job.sent + length - job.bytes > WINDOW_BYTES) return; // the next acknowledgement resumes
        if (this.socket.bufferedAmount > SOCKET_HIGH) {
          await new Promise(r => setTimeout(r, 25));
          continue;
        }
        const data = new Uint8Array(await job.file.slice(job.sent, job.sent + length).arrayBuffer());
        // The transfer may have ended while the file was read.
        if (this.job !== job || this.socket.readyState !== WebSocket.OPEN) return;
        const frame = new Uint8Array(9 + data.byteLength);
        frame[0] = FRAME_UP;
        frame.set(xidBytes(job.xid), 1);
        frame.set(data, 9);
        this.socket.send(frame);
        job.sent += data.byteLength;
      }
    } catch {
      const job = this.job;
      if (job) {
        this.send({ t: "cancel", xid: job.xid });
        this.finish({ ok: false, reason: "failed" });
      }
    } finally {
      this.pumping = false;
    }
  }
}
