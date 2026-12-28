// What someone gets at an address that isn't in use (docs/configuration.md#your-own-domain). The tunnel or proxy still
// leads here after Stop using, so the server itself has to turn those requests away.
import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "./config.ts";
import { NOT_IN_USE } from "./domain-check.ts";
import { knownLink, requestName } from "./links.ts";
import { dataDirOf, isLoopbackHost } from "./server-config.ts";
import { FORWARDING } from "./setup-secret.ts";

/**
 * Whether a request came through a tunnel or proxy to an address this server doesn't go by.
 *
 * With an address in use, only one that was in use or found before counts: a proxy may send any name of its own for the
 * one in use. Without one, everything that was passed on counts, unless REMOTE_TRUST_PROXY says a proxy belongs there.
 */
export function unusedAddress(req: IncomingMessage): boolean {
  if (!isLoopbackHost(req.socket.remoteAddress ?? "")) return false;
  const origin = requestName(req);
  if (origin === config.origin) return false;
  if (config.mode === "proxy") return !!origin && knownLink(dataDirOf(config.authFile), origin);
  // An address set with REMOTE_ORIGIN has its own proxy, whatever the saved mode says.
  if (config.ownOrigin && new URL(config.origin).hostname !== "localhost") return false;
  return !!origin || !config.trustProxy && FORWARDING.some((h) => req.headers[h] !== undefined);
}

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Remote Server</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-content:center;padding:24px;box-sizing:border-box;font:14px/1.5 system-ui,sans-serif}main{max-width:360px}h1{font-size:18px;font-weight:600;margin:0 0 6px}p{margin:0;opacity:.7}</style>
<main><h1>${NOT_IN_USE}</h1><p>To use it again, open Remote Server on its computer and choose it under Address.</p></main></html>`;

export function answerUnused(req: IncomingMessage, res: ServerResponse, path: string) {
  res.statusCode = 403;
  res.setHeader("Cache-Control", "no-store");
  if (path === "/api" || path.startsWith("/api/")) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    return void res.end(JSON.stringify({ error: `${NOT_IN_USE}.` }));
  }
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(req.method === "HEAD" ? undefined : page);
}
