import { FRAME_DOWN as FILE_DOWNLOAD, MAX_REPLY_BYTES } from "@remote/shared/files";
import { FRAME_DOWN as TRANSFER_DOWNLOAD, MAX_CONTROL_BYTES } from "@remote/shared/transfer";

export const UAC_TAG = Buffer.from("remote-uac-relay");

/** Helper records have a reserved prefix. Other records start with the session id and a type byte. */
export function recordKind(data: Buffer) {
  if (data.length >= 16 && data.compare(UAC_TAG, 0, 16, 0, 16) === 0) return "uac";
  if (data[16] === FILE_DOWNLOAD) return "files";
  return data[16] === TRANSFER_DOWNLOAD ? "transfer" : "stream";
}

const NORMAL = 16 * 1024;
export type HostMessage = { op: string; id?: unknown; [key: string]: unknown };

/** Folder listings and clipboard text can be long. Everything else stays small. */
const limit = (op: string) => op === "transfer" ? MAX_CONTROL_BYTES : op.startsWith("files") ? MAX_REPLY_BYTES : NORMAL;

/** Undefined closes the connection. Malformed short UAC notifications are ignored, as on older dashboards. */
export function readHostMessage(data: Buffer): HostMessage | "ignore" | undefined {
  if (data.length > Math.max(MAX_REPLY_BYTES, MAX_CONTROL_BYTES)) return;
  const text = data.toString();
  if (text === "unpair") return { op: "unpair" };
  if (text.startsWith("ended ")) return data.length > NORMAL ? undefined : { op: "ended", id: text.slice(6) };
  const uac = text.startsWith('{"op":"uac-');
  if (text[0] !== "{" || (uac && text.length > 200)) return;
  let m: HostMessage;
  try { m = JSON.parse(text); } catch { return uac ? "ignore" : undefined; }
  if (uac) return m.op === "uac-link" || m.op === "uac-begin" ? m : "ignore";
  if (typeof m.op !== "string" || data.length > limit(m.op)) return;
  if (m.op === "unpair" || m.op === "ended" || m.op.startsWith("uac-")) return;
  return m;
}
