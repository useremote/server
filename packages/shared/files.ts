// The file manager: browse folders on a paired computer, upload to it and download from it without a stream.
// No imports and no DOM: the dashboard server and page both check messages with these rules, and
// Remote Connect's src/files.rs mirrors them (a test there checks the limits match).
//
// Wire format
// - Browser to dashboard: JSON text frames, one message each (`Request`), and binary upload chunks
//   `[FRAME_UP][xid 8][data]`.
// - Dashboard to host: `{"op":"files-open","id":<session>,...}`, `{"op":"files-close","id":...}` and
//   `{"op":"files","id":<session>,"msg":{...}}`; upload chunks with the 16-byte session id in front.
// - Host to dashboard: `{"op":"files-opened","id":...,"roots":[...]}`, `{"op":"files-closed","id":...,"reason":...}`,
//   `{"op":"files","id":...,"msg":{...}}`, and download chunks `[session 16][FRAME_DOWN][xid 8][data]`, which reach
//   the browser without the session id.
// A path is a root id the computer chose plus folder names, never a path string: the computer resolves it inside
// that root and refuses anything that leaves it. Transfers reuse the stream's chunk size, window and size limit
// (packages/shared/transfer.ts) and carry a SHA-256 of the whole file.
import { CHUNK_BYTES, FILE_MAX_BYTES } from "./transfer.ts";

export { CHUNK_BYTES, FILE_MAX_BYTES, WINDOW_BYTES } from "./transfer.ts";
export const FILES_PROTOCOL = 1;
export const FRAME_UP = 0x12;
export const FRAME_DOWN = 0x13;
/** UTF-16 units in one file or folder name, as Windows counts them. */
export const SEGMENT_MAX = 255;
/** Folders below a root. */
export const DEPTH_MAX = 32;
/** Entries one listing returns. The rest are left out and the listing says so. */
export const ENTRIES_MAX = 2000;
/** The largest browser text message, and the largest host text message (a full listing). */
export const MAX_REQUEST_BYTES = 8 * 1024;
export const MAX_REPLY_BYTES = 512 * 1024;
/** How long the dashboard's open request lives, how long a folder request waits, and the idle limit. */
export const OPEN_MS = 10_000;
export const REQUEST_MS = 30_000;
export const IDLE_MS = 30 * 60_000;
/** File managers open at once on one computer. */
export const SESSIONS_MAX = 4;
/** Folder requests a browser may have waiting at once. */
export const PENDING_MAX = 8;
/** The largest browser frame: a chunk and its header. */
export const MAX_BROWSER_FRAME = CHUNK_BYTES + 9;

export type Reason =
  | "admin-required" | "not-found" | "exists" | "denied" | "disabled" | "invalid" | "too-large" | "busy" | "failed" | "timeout"
  | "cancelled" | "checksum" | "rate" | "unavailable";
export const REASONS: readonly Reason[] = ["admin-required", "not-found", "exists", "denied", "disabled", "invalid", "too-large", "busy", "failed",
  "timeout", "cancelled", "checksum", "rate", "unavailable"];

/** What to do when an upload's name is taken. "fail" is the default; the others are the person's explicit choice. */
export type Conflict = "fail" | "rename" | "replace";
export type Root = { id: string; name: string };
export type Entry = { name: string; dir: boolean; size: number; modified: number };
export type Where = { root: string; path: string[] };

/** Browser to dashboard. The dashboard forwards all but `open` and `end` to the computer. */
export type Request =
  | { t: "open"; ticket: string }
  | { t: "end" }
  | ({ t: "list"; rid: string } & Where)
  | ({ t: "mkdir"; rid: string; name: string } & Where)
  | ({ t: "rename"; rid: string; name: string; to: string } & Where)
  | ({ t: "get"; xid: string; name: string } & Where)
  | ({ t: "put"; xid: string; name: string; size: number; conflict: Conflict } & Where)
  | { t: "accept"; xid: string }
  | { t: "ack"; xid: string; bytes: number }
  | { t: "done"; xid: string; sha256?: string }
  | { t: "complete"; xid: string }
  | { t: "cancel"; xid: string };

/** Computer to browser, through the dashboard. */
export type Reply =
  | { t: "ready"; roots: Root[]; read: boolean; write: boolean }
  | ({ t: "listing"; rid: string; entries: Entry[]; truncated: boolean } & Where)
  | { t: "ok"; rid: string }
  | { t: "error"; reason: Reason; rid?: string; xid?: string }
  | { t: "offer"; xid: string; name: string; size: number }
  | { t: "accept"; xid: string }
  | { t: "ack"; xid: string; bytes: number }
  | { t: "done"; xid: string; sha256: string }
  | { t: "complete"; xid: string; name: string }
  | { t: "cancel"; xid: string; reason: Reason };

const XID = /^[0-9a-f]{16}$/;
const RID = /^[0-9a-z]{1,16}$/;
const ROOT = /^[a-z]{1,16}$/;
const SHA = /^[0-9a-f]{64}$/;
const TICKET = /^[0-9a-f]{32}$/;
// Windows reads the device name before the first dot and ignores trailing spaces: "CON .txt" is CON.
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³]) *(\..*)?$/i;
// Folders, streams (":"), wildcards, controls and characters that reorder how a name reads.
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*‪-‮⁦-⁩]/;

/**
 * A single file or folder name that means the same to Windows as it reads: no folders, alternate data streams,
 * device names, wildcards or controls, nothing Windows would trim, and not "." or "..". Both ends apply it.
 */
export function validSegment(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= SEGMENT_MAX && !FORBIDDEN.test(name) &&
    name !== "." && name !== ".." && !/[. ]$/.test(name) && !/^\s/.test(name) && !RESERVED.test(name);
}

export const isReason = (value: unknown): value is Reason => typeof value === "string" && (REASONS as readonly string[]).includes(value);
const count = (value: unknown, max: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

function where(m: Record<string, unknown>): Where | undefined {
  if (typeof m.root !== "string" || !ROOT.test(m.root) || !Array.isArray(m.path) || m.path.length > DEPTH_MAX || !m.path.every(validSegment)) return;
  return { root: m.root, path: [...m.path] as string[] };
}

/** Parses one browser message, or undefined when it is malformed. Only known fields survive. */
export function parseRequest(raw: unknown): Request | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const m = raw as Record<string, unknown>;
  const xid = typeof m.xid === "string" && XID.test(m.xid) ? m.xid : undefined;
  const rid = typeof m.rid === "string" && RID.test(m.rid) ? m.rid : undefined;
  switch (m.t) {
    case "open": return typeof m.ticket === "string" && TICKET.test(m.ticket) ? { t: "open", ticket: m.ticket } : undefined;
    case "end": return { t: "end" };
    case "list": {
      const at = where(m);
      return rid && at ? { t: "list", rid, ...at } : undefined;
    }
    case "mkdir": {
      const at = where(m);
      return rid && at && validSegment(m.name) ? { t: m.t, rid, name: m.name, ...at } : undefined;
    }
    case "rename": {
      const at = where(m);
      return rid && at && validSegment(m.name) && validSegment(m.to) && m.name !== m.to ? { t: "rename", rid, name: m.name, to: m.to, ...at } : undefined;
    }
    case "get": {
      const at = where(m);
      return xid && at && validSegment(m.name) ? { t: "get", xid, name: m.name, ...at } : undefined;
    }
    case "put": {
      const at = where(m);
      const conflict = m.conflict === undefined ? "fail" : m.conflict;
      if (!xid || !at || !validSegment(m.name) || !count(m.size, FILE_MAX_BYTES) || (conflict !== "fail" && conflict !== "rename" && conflict !== "replace")) return;
      return { t: "put", xid, name: m.name, size: m.size as number, conflict, ...at };
    }
    case "accept": case "complete": case "cancel": return xid ? { t: m.t, xid } : undefined;
    case "ack": return xid && count(m.bytes, FILE_MAX_BYTES) ? { t: "ack", xid, bytes: m.bytes as number } : undefined;
    case "done":
      if (!xid || (m.sha256 !== undefined && (typeof m.sha256 !== "string" || !SHA.test(m.sha256)))) return;
      return m.sha256 === undefined ? { t: "done", xid } : { t: "done", xid, sha256: m.sha256 as string };
  }
}

/** Parses one message from the computer, or undefined when it is malformed. */
export function parseReply(raw: unknown): Reply | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const m = raw as Record<string, unknown>;
  const xid = typeof m.xid === "string" && XID.test(m.xid) ? m.xid : undefined;
  const rid = typeof m.rid === "string" && RID.test(m.rid) ? m.rid : undefined;
  switch (m.t) {
    case "listing": {
      const at = where(m);
      if (!rid || !at || !Array.isArray(m.entries) || m.entries.length > ENTRIES_MAX) return;
      const entries: Entry[] = [];
      for (const e of m.entries as Record<string, unknown>[]) {
        if (!e || typeof e !== "object" || !validSegment(e.name) || typeof e.dir !== "boolean" || !count(e.size, Number.MAX_SAFE_INTEGER) ||
          !count(e.modified, Number.MAX_SAFE_INTEGER)) return;
        entries.push({ name: e.name, dir: e.dir, size: e.size as number, modified: e.modified as number });
      }
      return { t: "listing", rid, entries, truncated: m.truncated === true, ...at };
    }
    case "ok": return rid ? { t: "ok", rid } : undefined;
    case "error":
      if (!isReason(m.reason)) return;
      return { t: "error", reason: m.reason, ...(rid ? { rid } : {}), ...(xid ? { xid } : {}) };
    case "offer": return xid && validSegment(m.name) && count(m.size, FILE_MAX_BYTES) ? { t: "offer", xid, name: m.name, size: m.size as number } : undefined;
    case "accept": return xid ? { t: "accept", xid } : undefined;
    case "ack": return xid && count(m.bytes, FILE_MAX_BYTES) ? { t: "ack", xid, bytes: m.bytes as number } : undefined;
    case "done": return xid && typeof m.sha256 === "string" && SHA.test(m.sha256) ? { t: "done", xid, sha256: m.sha256 } : undefined;
    case "complete": return xid && validSegment(m.name) ? { t: "complete", xid, name: m.name } : undefined;
    case "cancel": return xid && isReason(m.reason) ? { t: "cancel", xid, reason: m.reason } : undefined;
  }
}

/** The roots a computer offers when a file manager opens. */
export function parseRoots(raw: unknown): Root[] | undefined {
  if (!Array.isArray(raw) || raw.length > 16) return;
  const roots: Root[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !ROOT.test(r.id) || !validSegment(r.name)) return;
    roots.push({ id: r.id, name: r.name });
  }
  return roots;
}

/** Words for a reason, for the page. */
export function reasonText(reason: Reason) {
  switch (reason) {
    case "not-found": return "It isn't there any more. Refresh the folder.";
    case "exists": return "Something with that name is already there.";
    case "admin-required": return "You need admin rights to access this item.";
    case "denied": return "Your access doesn't allow this.";
    case "disabled": return "File access is turned off on the computer.";
    case "invalid": return "That name or place isn't allowed.";
    case "too-large": return "That file is larger than 256 MB.";
    case "busy": return "Another transfer is in progress.";
    case "failed": return "The computer couldn't do that.";
    case "timeout": return "The computer didn't answer in time.";
    case "cancelled": return "The transfer was cancelled.";
    case "checksum": return "The file didn't arrive intact.";
    case "rate": return "Too many requests. Wait a minute and try again.";
    case "unavailable": return "The file manager closed.";
  }
}
