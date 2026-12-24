// Clipboard text and file transfer between a viewer and a host, relayed by the dashboard.
// No imports and no DOM: the dashboard server and page both parse with these rules, and
// Remote Connect's src/transfer.rs mirrors the limits (a test there checks they match).
//
// Wire format
// - JSON control messages. Viewer to dashboard: a text frame `{"transfer":{...}}`. Dashboard to host:
//   `{"op":"transfer","id":<session>,"msg":{...}}`, and back the same way. Dashboard to viewer: `{"transfer":{...}}`.
// - File bytes. Viewer to dashboard: binary `[FRAME_UP][xid 8 bytes][data]`. Dashboard to host: the same frame
//   prefixed by the 16-byte session id. Host to dashboard: `[session 16][FRAME_DOWN][xid 8][data]`, which reaches
//   the viewer without the session id.
// Every message is checked again at each hop. A transfer needs the dashboard's session permission and the
// host's local switch. Nothing names a path: the viewer picks files in the browser, the host saves to its
// own inbox, and the person at the host picks what to send.

export const TRANSFER_PROTOCOL = 1;
/** UTF-8 bytes of clipboard text, either way. Text only: no HTML, images or files. */
export const CLIP_MAX_BYTES = 64 * 1024;
export const FILE_MAX_BYTES = 256 * 1024 * 1024;
/** Small enough that one chunk queued on a socket stays under the input backlog guard in devices.ts. */
export const CHUNK_BYTES = 32 * 1024;
/** Bytes a sender may have in flight before the receiver acknowledges them. */
export const WINDOW_BYTES = 1024 * 1024;
export const NAME_MAX = 120;
export const CLIPS_PER_MINUTE = 20;
export const OFFERS_PER_MINUTE = 6;
/** How long an offer waits for the other side to accept. */
export const OFFER_MS = 60_000;
/** A running transfer with no progress for this long is cancelled. */
export const STALL_MS = 30_000;
/** How long a clipboard read waits for the host. */
export const CLIP_REPLY_MS = 10_000;
export const FRAME_UP = 0x10;
export const FRAME_DOWN = 0x11;
/** The largest viewer frame: a chunk and its header. */
export const MAX_VIEWER_FRAME = CHUNK_BYTES + 9;
/** The largest JSON control message, which a full clipboard escaped as JSON fits in. */
export const MAX_CONTROL_BYTES = CLIP_MAX_BYTES * 6 + 256;

/** `private`: the computer's clipboard holds content an app marked as private, such as a password manager's. */
export type Reason = "disabled" | "denied" | "busy" | "too-large" | "rate" | "timeout" | "failed" | "cancelled" | "unavailable" | "private";
export const REASONS: readonly Reason[] = ["disabled", "denied", "busy", "too-large", "rate", "timeout", "failed", "cancelled", "unavailable", "private"];

/** What each side can do now. The dashboard ANDs the host's switches with the session's permissions. */
export type Abilities = { clipboardIn: boolean; clipboardOut: boolean; filesIn: boolean; filesOut: boolean };

export type Message =
  | { t: "hello"; v: number } & Abilities
  | { t: "clip-put"; text: string }
  | { t: "clip-get" }
  | { t: "clip"; text: string }
  | { t: "clip-done" }
  | { t: "error"; reason: Reason; xid?: string }
  | { t: "offer"; xid: string; name: string; size: number }
  | { t: "accept"; xid: string }
  | { t: "reject"; xid: string; reason: Reason }
  | { t: "ack"; xid: string; bytes: number }
  | { t: "done"; xid: string }
  | { t: "complete"; xid: string; name: string }
  | { t: "cancel"; xid: string; reason: Reason };

const XID = /^[0-9a-f]{16}$/;
const isReason = (value: unknown): value is Reason => typeof value === "string" && (REASONS as readonly string[]).includes(value);
const count = (value: unknown, max: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

export function utf8Length(text: string) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

/** Clipboard text that may cross: bounded, no NUL. Line endings are kept. */
export function validClip(text: unknown): text is string {
  return typeof text === "string" && !text.includes("\u0000") && utf8Length(text) <= CLIP_MAX_BYTES;
}

// Windows reads the device name before the first dot and ignores trailing spaces: "CON .txt" is CON.
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3]) *(\..*)?$/i;
/**
 * A file name safe to show and save on Windows: no folders, control or reserved characters, no reserved device
 * names, no trailing dots or spaces. Returns "" when nothing usable remains. Both ends apply it.
 */
/** Windows drops trailing dots and spaces when it creates a file, so strip every kind of blank and dot from the end. */
function tidy(name: string) {
  // By hand: a pattern for the end takes quadratic time on a long run of blanks, and names come from the other side.
  let end = name.length;
  while (end && /[.\s]/.test(name[end - 1]!)) end--;
  return name.slice(0, end).replace(/^\s+/, "");
}

export function safeName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const base = raw.split(/[\\/]/).pop() ?? "";
  let name = tidy(base.replace(/[\u0000-\u001f\u007f-\u009f<>:"|?*‪-‮⁦-⁩]/g, "_"));
  if (!name) return "";
  if (RESERVED.test(name)) name = "_" + name;
  if (name.length > NAME_MAX) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
    // Cut at whole characters, as the host does, never inside a surrogate pair.
    let stem = "";
    for (const c of name) {
      if (stem.length + c.length > NAME_MAX - ext.length) break;
      stem += c;
    }
    name = tidy(stem + ext);
  }
  return name;
}

/** Parses one control message, or undefined if it is malformed. Only known fields survive. */
export function parseMessage(raw: unknown): Message | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const m = raw as Record<string, unknown>;
  const xid = typeof m.xid === "string" && XID.test(m.xid) ? m.xid : undefined;
  switch (m.t) {
    case "hello": {
      if (!count(m.v, 1000)) return;
      const flags = ["clipboardIn", "clipboardOut", "filesIn", "filesOut"] as const;
      // A missing or non-boolean switch counts as off.
      const abilities = Object.fromEntries(flags.map(k => [k, m[k] === true])) as Abilities;
      return { t: "hello", v: m.v as number, ...abilities };
    }
    case "clip-put": case "clip": return validClip(m.text) ? { t: m.t, text: m.text } : undefined;
    case "clip-get": case "clip-done": return { t: m.t };
    case "error": return isReason(m.reason) ? { t: "error", reason: m.reason, ...(xid ? { xid } : {}) } : undefined;
    case "offer": {
      const name = safeName(m.name);
      return xid && name && count(m.size, FILE_MAX_BYTES) ? { t: "offer", xid, name, size: m.size as number } : undefined;
    }
    case "accept": case "done": return xid ? { t: m.t, xid } : undefined;
    case "reject": case "cancel": return xid && isReason(m.reason) ? { t: m.t, xid, reason: m.reason } : undefined;
    case "ack": return xid && count(m.bytes, FILE_MAX_BYTES) ? { t: "ack", xid, bytes: m.bytes as number } : undefined;
    case "complete": {
      const name = safeName(m.name);
      return xid && name ? { t: "complete", xid, name } : undefined;
    }
  }
}

export const xidBytes = (xid: string) => Uint8Array.from(xid.match(/../g)!.map(h => parseInt(h, 16)));
export const xidHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
export function newXid() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return xidHex(bytes);
}

/** Words for a reason, for either side's UI. */
export function reasonText(reason: Reason) {
  switch (reason) {
    case "disabled": return "The person at the computer has turned this off.";
    case "denied": return "Your access does not allow this.";
    case "busy": return "Another transfer is in progress.";
    case "too-large": return "That is too large to send.";
    case "rate": return "Too many requests. Wait a minute and try again.";
    case "timeout": return "The transfer timed out.";
    case "failed": return "The transfer failed.";
    case "cancelled": return "The transfer was cancelled.";
    case "unavailable": return "Transfers aren't available in this session.";
    case "private": return "The computer's clipboard holds private content, such as a password, and was not shared.";
  }
}

/** Sliding one-minute counter. */
export class RateLimit {
  private hits: number[] = [];
  private limit: number;
  constructor(limit: number) { this.limit = limit; }
  take(now = Date.now()) {
    this.hits = this.hits.filter(t => t > now - 60_000);
    if (this.hits.length >= this.limit) return false;
    this.hits.push(now);
    return true;
  }
}
