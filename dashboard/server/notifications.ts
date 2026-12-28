// The notification center: a per-member list in memory with a small capped copy on disk, pushed to open pages over
// one server-sent event stream. Callers choose who is told (they know the device and the roles); this module keeps the
// lists, merges repeats and resolves actionable items for everyone at once.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "./config.ts";
import { cookies, HttpError, jsonBody, send, type Routes } from "./http.ts";
import { writePrivateFile } from "./private-files.ts";
import { dataDirOf } from "./server-config.ts";
import { identity, load } from "./store.ts";

export const NOTE_KINDS = ["assistance", "approval", "device", "control", "presence", "security"] as const;
export type NoteKind = typeof NOTE_KINDS[number];
/** `info` needs nothing. An actionable item starts `pending` and ends once, for everyone. */
export type NoteState = "info" | "pending" | "completed" | "denied" | "expired";
export type Note = {
  id: string; kind: NoteKind; title: string; body?: string; deviceId?: string;
  /** What an action names: the session to approve, or the assistance request. Never anything more private. */
  ref?: string;
  /** Repeats with the same key replace each other, and resolving a key resolves every member's copy. */
  key?: string;
  state: NoteState; createdAt: number; read: boolean;
  /** Who acted, for completed or denied items. */
  by?: string;
};

const MAX_PER_MEMBER = 50;
const KEEP_MS = 30 * 86_400_000;
/** Keys of the items about an account waiting for approval: this, then the account's id. */
export const ACCOUNT = "account:";
/** Where the file keeps what presence.ts remembers. Not a member: older versions skip a value that isn't a list. */
const PRESENCE = "$presence";
export type PresenceMemory = Record<string, { told: boolean; away?: number; name?: string }>;
let remembered: PresenceMemory = {};
const lists = new Map<string, Note[]>();
let loaded = false;
const file = () => process.env.REMOTE_NOTIFICATIONS_FILE ?? join(dataDirOf(config.authFile), "notifications.json");

function ensure() {
  if (loaded) return;
  loaded = true;
  try {
    const path = file();
    if (!existsSync(path)) return;
    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, Note[]>;
    const now = Date.now();
    const kept = (saved as Record<string, unknown>)[PRESENCE];
    if (kept && typeof kept === "object" && !Array.isArray(kept)) remembered = kept as PresenceMemory;
    for (const [member, notes] of Object.entries(saved)) {
      if (!Array.isArray(notes)) continue;
      // A restart ends every pending request: nothing on disk can still be acted on. Accounts waiting for approval are
      // kept in the account file, so their items stay (invites.ts syncApprovals).
      lists.set(member, notes.filter(n => n && NOTE_KINDS.includes(n.kind) && now - n.createdAt < KEEP_MS).slice(0, MAX_PER_MEMBER)
        .map(n => n.state === "pending" && !n.key?.startsWith(ACCOUNT) ? { ...n, state: "expired" as const } : n));
    }
  } catch { /* unreadable: start empty */ }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function write() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  try { writePrivateFile(file(), JSON.stringify({ ...Object.fromEntries(lists), [PRESENCE]: remembered })); } catch { /* kept in memory */ }
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(write, 200);
  saveTimer.unref();
}
// A change right before the server stops is not lost.
process.on("exit", () => { if (saveTimer) write(); });

/** Open event streams, by member. */
const streams = new Map<string, Set<{ res: ServerResponse; token: string }>>();

function view(member: string) {
  const items = lists.get(member) ?? [];
  return { items, unread: items.filter(n => !n.read).length };
}

function push(member: string) {
  const open = streams.get(member);
  if (!open?.size) return;
  const d = load();
  const body = `event: notifications\ndata: ${JSON.stringify(view(member))}\n\n`;
  for (const stream of open) {
    // A stream lives only as long as the sign-in it was opened with.
    if (identity(stream.token, d)?.id !== member) { stream.res.end(); open.delete(stream); continue; }
    stream.res.write(body);
  }
}

/**
 * Tells these members. With a key, an earlier item of the same key is replaced (one item per approval request or per
 * device's presence), so repeats never pile up. `at` is when it happened, if that wasn't now. Newest first.
 */
export function notify(members: Iterable<string>, note: Omit<Note, "id" | "createdAt" | "read" | "state"> & { state?: NoteState }, at = Date.now()) {
  ensure();
  const now = Date.now();
  for (const member of new Set(members)) {
    if (!member) continue;
    const list = (lists.get(member) ?? []).filter(n => !(note.key && n.key === note.key) && now - n.createdAt < KEEP_MS);
    list.unshift({ ...note, state: note.state ?? "info", id: randomBytes(9).toString("base64url"), createdAt: at, read: false });
    lists.set(member, list.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_PER_MEMBER));
    push(member);
  }
  save();
}

/** Ends a pending item for everyone who has it, or only those `who` picks. Only the first resolution counts. Returns whether it was pending. */
export function resolve(key: string, state: Exclude<NoteState, "info" | "pending">, by?: string, who = (_member: string) => true) {
  ensure();
  let changed = false;
  for (const [member, list] of lists) {
    if (!who(member)) continue;
    let mine = false;
    for (const n of list) if (n.key === key && n.state === "pending") { n.state = state; n.by = by; mine = true; }
    if (mine) { changed = true; push(member); }
  }
  if (changed) save();
  return changed;
}

/** Whether `key` is still waiting for someone to act, or for this member. */
export function pending(key: string, member?: string) {
  ensure();
  for (const [id, list] of lists) if ((member === undefined || id === member) && list.some(n => n.key === key && n.state === "pending")) return true;
  return false;
}

/** The keys starting with `prefix` that still wait. */
export function pendingKeys(prefix: string) {
  ensure();
  return new Set([...lists.values()].flat().filter(n => n.state === "pending" && n.key?.startsWith(prefix)).map(n => n.key!));
}

/** Everyone who has a list. */
export function noted() {
  ensure();
  return [...lists.keys()];
}

/** The newest item with this key, whoever has it. */
export function latestNote(key: string): Note | undefined {
  ensure();
  return [...lists.values()].flat().filter(n => n.key === key).sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** Drops the items `gone` picks, from everyone's list. */
export function dropNotes(gone: (note: Note) => boolean) {
  ensure();
  for (const [member, list] of lists) {
    const left = list.filter(n => !gone(n));
    if (left.length === list.length) continue;
    lists.set(member, left);
    save();
    push(member);
  }
}

/** The device these items are about has another name now. */
export function renameNotes(key: string, from: string, to: string) {
  ensure();
  for (const [member, list] of lists) {
    const mine = list.filter(n => n.key === key && n.title.startsWith(from + " "));
    if (!mine.length) continue;
    for (const n of mine) n.title = to + n.title.slice(from.length);
    save();
    push(member);
  }
}

/** What presence.ts remembers about devices, kept in the same file. */
export function presenceMemory(): PresenceMemory {
  ensure();
  return remembered;
}
export function remember(next: PresenceMemory) {
  ensure();
  remembered = next;
  save();
}

/** A request that still waits for this person's answer. Only answering it, or its end, takes it off the list. */
const needsAnswer = (n: Note) => n.state === "pending" && n.kind === "approval";

/** Drops everything for a member whose account is gone. */
export function forget(member: string) {
  ensure();
  if (lists.delete(member)) save();
  for (const s of streams.get(member) ?? []) s.res.end();
  streams.delete(member);
}

const session = (req: IncomingMessage) => cookies(req)[config.sessionCookie];
function me(req: IncomingMessage) {
  const who = identity(session(req));
  if (!who) throw new HttpError(401, "Sign in to Remote first.");
  return who;
}

export const notificationRoutes: Routes = {
  "GET /api/notifications": async (req, res) => {
    ensure();
    send(res, 200, view(me(req).id));
  },
  "POST /api/notifications/read": async (req, res) => {
    ensure();
    const who = me(req);
    const body = await jsonBody<{ ids?: unknown; all?: unknown }>(req);
    const ids = Array.isArray(body?.ids) && body.ids.length <= MAX_PER_MEMBER && body.ids.every(id => typeof id === "string") ? new Set(body.ids as string[]) : undefined;
    if (!ids && body?.all !== true) throw new HttpError(400, "Say which notifications were read.");
    for (const n of lists.get(who.id) ?? []) if (body.all === true || ids!.has(n.id)) n.read = true;
    save();
    push(who.id);
    send(res, 200, view(who.id));
  },
  // Deletes this person's own copy. A request that still needs their answer stays.
  "DELETE /api/notifications/:id": async (req, res, params) => {
    ensure();
    const who = me(req);
    const list = lists.get(who.id) ?? [];
    const note = list.find(n => n.id === params.id);
    if (note && needsAnswer(note)) throw new HttpError(409, "Answer this request first.");
    if (note) {
      lists.set(who.id, list.filter(n => n !== note));
      save();
      push(who.id);
    }
    send(res, 200, view(who.id));
  },
  "DELETE /api/notifications": async (req, res) => {
    ensure();
    const who = me(req);
    lists.set(who.id, (lists.get(who.id) ?? []).filter(needsAnswer));
    save();
    push(who.id);
    send(res, 200, view(who.id));
  },
  // One stream per open page: the list as it changes. Pages without it still read GET /api/notifications.
  "GET /api/notifications/stream": async (req, res) => {
    ensure();
    const who = me(req);
    const token = session(req)!;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const open = streams.get(who.id) ?? new Set();
    streams.set(who.id, open);
    const stream = { res, token };
    open.add(stream);
    res.write(`retry: 5000\nevent: notifications\ndata: ${JSON.stringify(view(who.id))}\n\n`);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 25_000).unref();
    req.on("close", () => { clearInterval(keepAlive); open.delete(stream); });
  },
};
