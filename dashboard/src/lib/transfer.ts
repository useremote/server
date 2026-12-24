// The viewer's side of clipboard text in a stream. stream.ts hands over every `{"transfer":...}` frame; this module
// answers on the same socket. Nothing happens without a click here: the person types or pastes the text to send, or
// asks for the computer's text. Files are not sent in a stream: the device's Files tab has the file manager
// (lib/files.ts), so a file the computer offers here is declined. See packages/shared/transfer.ts.
import { useSyncExternalStore } from "react";
import { parseMessage, reasonText, validClip, type Abilities, type Message } from "@remote/shared/transfer";
import { toasts } from "./store";

export type TransferView = {
  abilities: Abilities;
  clip?: "sending" | "reading";
  /** Text read from the computer, waiting for you to copy it. */
  copied?: string;
};

type Session = { id: string; socket: WebSocket; view: TransferView };

const NONE: Abilities = { clipboardIn: false, clipboardOut: false, filesIn: false, filesOut: false };
const EMPTY: TransferView = { abilities: NONE };

const sessions = new Map<string, Session>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export function useTransfer(id: string): TransferView {
  return useSyncExternalStore(subscribe, () => sessions.get(id)?.view ?? EMPTY);
}

function change(s: Session, next: Partial<TransferView>) {
  s.view = { ...s.view, ...next };
  emit();
}

function notify(title: string, error = false) {
  toasts.add({ title, timeout: error ? 8000 : 5000 });
}

function send(s: Session, msg: Message) {
  if (s.socket.readyState === WebSocket.OPEN) s.socket.send(JSON.stringify({ transfer: msg }));
}

/** The session for this socket. A new socket (a reconnect) starts over. */
function bind(id: string, socket: WebSocket): Session {
  const current = sessions.get(id);
  if (current?.socket === socket) return current;
  const s: Session = { id, socket, view: EMPTY };
  sessions.set(id, s);
  socket.addEventListener("close", () => {
    if (sessions.get(id) !== s) return;
    sessions.delete(id);
    emit();
  });
  emit();
  return s;
}

/** A `transfer` text frame from the dashboard. */
export function transferMessage(id: string, socket: WebSocket, raw: unknown) {
  const s = bind(id, socket);
  const msg = parseMessage(raw);
  if (!msg) return;
  switch (msg.t) {
    case "hello": {
      const abilities = { clipboardIn: msg.clipboardIn, clipboardOut: msg.clipboardOut, filesIn: false, filesOut: false };
      return change(s, { abilities, ...(abilities.clipboardOut ? {} : { copied: undefined }) });
    }
    case "clip-done":
      change(s, { clip: undefined });
      return notify("Text sent to the computer's clipboard");
    case "clip":
      return change(s, { clip: undefined, copied: s.view.clip === "reading" ? msg.text : s.view.copied });
    case "error":
      if (msg.xid) return;
      change(s, { clip: undefined });
      return notify(reasonText(msg.reason), true);
    case "offer":
      // Files go through the Files tab, never the stream.
      return send(s, { t: "reject", xid: msg.xid, reason: "unavailable" });
  }
}

function active(id: string) {
  const s = sessions.get(id);
  return s && s.socket.readyState === WebSocket.OPEN ? s : undefined;
}

/** Sends text to the computer's clipboard. The text comes from what the person typed or pasted. */
export function sendText(id: string, text: string): string | undefined {
  const s = active(id);
  if (!s?.view.abilities.clipboardIn) return reasonText("unavailable");
  if (!text) return "Enter the text to send.";
  if (!validClip(text)) return "That text is too long to send. The limit is 64 KB.";
  if (s.view.clip) return reasonText("busy");
  change(s, { clip: "sending" });
  send(s, { t: "clip-put", text });
}

/** Asks for the computer's clipboard text. It arrives in `copied`, for the person to copy. */
export function readText(id: string) {
  const s = active(id);
  if (!s?.view.abilities.clipboardOut || s.view.clip) return;
  change(s, { clip: "reading", copied: undefined });
  send(s, { t: "clip-get" });
}

export function forgetCopied(id: string) {
  const s = sessions.get(id);
  if (s) change(s, { copied: undefined });
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + " bytes";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}
