// The owner's remote terminal, relayed by the dashboard between the owner's browser and a host.
// No imports and no DOM: the dashboard server and page both use these rules, and Remote Connect's src/terminal.rs
// mirrors the limits (a test there checks they match).
//
// Wire format
// - Browser to dashboard, on the WebSocket /api/terminal/<device id>: JSON text frames
//   `{"t":"open","ticket":...,"cols":n,"rows":n}` (first, once), `{"t":"input","data":"..."}` (with `"auto":true` for
//   the page's own answers to the shell's queries, which don't count as activity; see isVtReply),
//   `{"t":"resize","cols":n,"rows":n}` and `{"t":"end"}`.
// - Dashboard to browser: `{"t":"status","state":"opening"|"open"}` as text, terminal output as binary frames
//   (UTF-8 bytes, which may split a character), and a close frame whose reason says why it ended.
// - Dashboard to host, on the host's own link: `{"op":"terminal-open","id","cols","rows","owner","ttlMs","expiresAt"}`,
//   `{"op":"terminal-input","id","data"}` (and `"auto":true` as above), `{"op":"terminal-resize","id","cols","rows"}`, `{"op":"terminal-close","id","reason"}`.
// - Host to dashboard: `{"op":"terminal-opened","id"}`, `{"op":"terminal-output","id","data":<base64>}` and
//   `{"op":"terminal-closed","id","reason"}`. Its health reports carry `"terminal": true` while the person at the
//   computer allows a terminal and it can run one now.
// Every message is checked again at each hop. Nothing here is ever written to a log: the activity journal records
// that a terminal opened and why it closed, never what was typed or shown.

export const TERMINAL_PROTOCOL = 1;
/** UTF-8 bytes of one input message. Longer pastes are sent in pieces. */
export const INPUT_MAX_BYTES = 4 * 1024;
/** The most the browser sends for one paste. */
export const PASTE_MAX_BYTES = 64 * 1024;
/** Input allowed per second once the burst is used up, on the dashboard and again on the host. */
export const INPUT_BYTES_PER_SECOND = 16 * 1024;
export const INPUT_BURST_BYTES = 64 * 1024;
/** Bytes of output in one host message, before base64. */
export const OUTPUT_CHUNK_BYTES = 8 * 1024;
/** Output the host sends per second at most. The shell waits when it writes faster. */
export const OUTPUT_BYTES_PER_SECOND = 256 * 1024;
/** No input for this long ends the terminal. */
export const IDLE_MS = 15 * 60_000;
/** A terminal ends after this long whatever happens in it. */
export const LIFETIME_MS = 4 * 60 * 60_000;
/** How long an open request, and the ticket the browser opens it with, stays valid. */
export const OPEN_MS = 10_000;
export const MIN_COLS = 20;
export const MAX_COLS = 400;
export const MIN_ROWS = 5;
export const MAX_ROWS = 200;
/** The largest browser message: a full input message escaped as JSON fits. */
export const MAX_CLIENT_BYTES = INPUT_MAX_BYTES * 6 + 256;

/**
 * Why a terminal ended. The host sends `local`, `disabled`, `idle`, `lifetime`, `locked`, `disconnected`, `exited`,
 * `error` and `refused`; the dashboard adds the rest.
 */
export type CloseReason =
  | "owner" | "browser" | "signed-out" | "removed" | "local" | "disabled" | "idle" | "lifetime" | "locked" | "disconnected"
  | "exited" | "error" | "refused";
export const CLOSE_REASONS: readonly CloseReason[] = ["owner", "browser", "signed-out", "removed", "local", "disabled", "idle", "lifetime",
  "locked", "disconnected", "exited", "error", "refused"];
export const isCloseReason = (value: unknown): value is CloseReason => typeof value === "string" && (CLOSE_REASONS as readonly string[]).includes(value);

/** Words for the activity log and both UIs. */
export function closeText(reason: CloseReason) {
  switch (reason) {
    case "owner": return "ended by the owner";
    case "browser": return "the owner's browser disconnected";
    case "signed-out": return "the owner's sign-in ended";
    case "removed": return "the computer was removed or hosting was turned off";
    case "local": return "ended on the computer";
    case "disabled": return "turned off on the computer";
    case "idle": return "idle timeout";
    case "lifetime": return "time limit reached";
    case "locked": return "emergency lock turned on";
    case "disconnected": return "the computer disconnected";
    case "exited": return "the shell exited";
    case "error": return "error";
    case "refused": return "refused by the computer";
  }
}

export const validSize = (cols: unknown, rows: unknown) =>
  Number.isSafeInteger(cols) && Number.isSafeInteger(rows) &&
  (cols as number) >= MIN_COLS && (cols as number) <= MAX_COLS && (rows as number) >= MIN_ROWS && (rows as number) <= MAX_ROWS;

export function utf8Bytes(text: string) {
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

/** Input that may cross: text, not empty, no NUL, bounded. Control characters such as Ctrl+C are input too. */
export const validInput = (data: unknown): data is string =>
  typeof data === "string" && data.length > 0 && !data.includes("\u0000") && utf8Bytes(data) <= INPUT_MAX_BYTES;

/**
 * An answer a terminal sends by itself to the shell's query, such as a cursor position (`ESC[12;5R`), device
 * attributes (`ESC[?1;0c`) or status (`ESC[0n`). Only these may be marked automatic, so typing can't pass as one.
 * Remote Connect's src/terminal.rs `vt_reply` is the same check.
 */
export const isVtReply = (data: string) => /^\u001b\[[?>]?[0-9;]{0,32}[Rcn]$/.test(data);

export type ClientMessage =
  | { t: "open"; ticket: string; cols: number; rows: number }
  | { t: "input"; data: string; auto?: true }
  | { t: "resize"; cols: number; rows: number }
  | { t: "end" };

const TICKET = /^[a-f0-9]{32}$/;

/** Parses one browser message, or undefined if it is malformed. Only known fields survive. */
export function parseClient(raw: string): ClientMessage | undefined {
  if (raw.length > MAX_CLIENT_BYTES) return;
  let m: Record<string, unknown>;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m !== "object" || Array.isArray(m)) return;
  switch (m.t) {
    case "open": return typeof m.ticket === "string" && TICKET.test(m.ticket) && validSize(m.cols, m.rows)
      ? { t: "open", ticket: m.ticket, cols: m.cols as number, rows: m.rows as number } : undefined;
    case "input":
      if (!validInput(m.data) || (m.auto !== undefined && m.auto !== true)) return;
      if (m.auto === true) return isVtReply(m.data) ? { t: "input", data: m.data, auto: true } : undefined;
      return { t: "input", data: m.data };
    case "resize": return validSize(m.cols, m.rows) ? { t: "resize", cols: m.cols as number, rows: m.rows as number } : undefined;
    case "end": return { t: "end" };
  }
}

/** A token bucket: `burst` bytes at once, refilled at `perSecond`. */
export class Bucket {
  private tokens: number;
  private at: number;
  private perSecond: number;
  private burst: number;
  constructor(perSecond: number, burst: number, now = Date.now()) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.tokens = burst;
    this.at = now;
  }
  take(bytes: number, now = Date.now()) {
    this.tokens = Math.min(this.burst, this.tokens + Math.max(0, now - this.at) * this.perSecond / 1000);
    this.at = now;
    if (bytes > this.tokens) return false;
    this.tokens -= bytes;
    return true;
  }
}
