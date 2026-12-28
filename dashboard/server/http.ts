// Small HTTP helpers shared by the auth routes.
import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "./config.ts";
import { FORWARDING } from "./setup-secret.ts";
import { isLoopbackHost, localhostOrigin } from "./server-config.ts";

export class HttpError extends Error {
  status: number;
  /** Extra fields for the JSON answer, such as `reverify: true`. */
  details?: Record<string, unknown>;
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export type Handler = (req: IncomingMessage, res: ServerResponse, params: Record<string, string>, url: URL) => Promise<void>;
export type Routes = Record<string, Handler>;

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Every cookie is __Host-, Secure and HttpOnly. Only the single sign-on round trip needs SameSite=Lax. */
export function cookie(name: string, value: string, maxAgeSeconds: number, sameSite: "Strict" | "Lax" = "Strict") {
  return `${name}=${value}; Path=/; Max-Age=${Math.round(maxAgeSeconds)}; Secure; HttpOnly; SameSite=${sameSite}`;
}

export function send(res: ServerResponse, status: number, body?: unknown, setCookies: string[] = []) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  if (setCookies.length) res.setHeader("Set-Cookie", setCookies);
  if (body === undefined) return void res.end();
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

export function redirect(res: ServerResponse, location: string, setCookies: string[] = []) {
  res.statusCode = 302;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Location", location);
  if (setCookies.length) res.setHeader("Set-Cookie", setCookies);
  res.end();
}

export async function jsonBody<T>(req: IncomingMessage): Promise<Partial<T>> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "Send JSON.");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, "Request too large.");
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" ? (value as Partial<T>) : {};
  } catch {
    throw new HttpError(400, "That request wasn't valid JSON.");
  }
}

/** The port a request came in on. */
const portOf = (req: IncomingMessage) => req.socket.localPort ?? config.port;

/**
 * The localhost address a request came to, when it came straight from this computer. http and https are the same server
 * (one-port.ts), and each is its own origin to a browser.
 */
export function localSite(req: IncomingMessage): string | null {
  const own = localhostOrigin((req.socket as { encrypted?: boolean }).encrypted ? "https" : "http", portOf(req));
  return req.headers.host === new URL(own).host && !FORWARDING.some(h => req.headers[h] !== undefined) && isLoopbackHost(req.socket.remoteAddress ?? "") ? own : null;
}

/** Whether a request came straight from this computer to the local address, past the proxy that serves the domain. */
export const direct = (req: IncomingMessage) => !!config.localOrigin && !!localSite(req);

/**
 * The address a page was opened at, and the name its passkeys belong to: the dashboard's own, or the local one beside
 * it. A passkey made at one doesn't work at the other, because browsers tie it to the name.
 *
 * The local address counts only for a request that came to it, over the scheme it names. So where it is the dashboard's
 * own, a request that came another way, such as through a proxy, belongs to no page.
 */
export function site(req: IncomingMessage): { origin: string; rpID: string } {
  const local = localSite(req);
  if (local && req.headers.origin === local) return { origin: local, rpID: "localhost" };
  if (config.origin === localhostOrigin("https", portOf(req)) || config.origin === localhostOrigin("http", portOf(req))) throw notOurs();
  return { origin: config.origin, rpID: config.rpID };
}

const notOurs = () => new HttpError(403, "This request didn't come from Remote.");

/** State-changing requests must come from Remote's own pages. SameSite=Strict cookies back this up. */
export function checkSameOrigin(req: IncomingMessage) {
  const from = req.headers["sec-fetch-site"];
  if (req.headers.origin !== site(req).origin || (from && from !== "same-origin")) {
    throw notOurs();
  }
}

/** A WebSocket close reason is limited to 123 bytes, and closing with a longer one throws. Never cuts a character in half. */
export const closeReason = (words: string) => Buffer.from(words).subarray(0, 120).toString().replace(/\uFFFD+$/, "");

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * A path inside Remote to return to after signing in, or /devices. Browsers drop tabs and newlines and read a backslash
 * as "/" when they parse a Location. So refuse those characters, parse the rest the same way, and keep only its path,
 * query and fragment.
 */
export function safeNext(value: unknown) {
  const fallback = "/devices";
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("/") || /[\u0000-\u0020\u007f\\]/.test(value)) return fallback;
  let url: URL;
  try {
    url = new URL(value, config.origin);
  } catch {
    return fallback;
  }
  const next = url.pathname + url.search + url.hash;
  // "//host" in what is sent back would itself leave the origin, for example from "/.//host".
  if (url.origin !== config.origin || next.startsWith("//") || /^\/sign-in(?:[/?#]|$)/.test(next)) return fallback;
  return next;
}
