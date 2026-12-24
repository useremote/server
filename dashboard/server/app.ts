import { browserRoutes } from "./browsers.ts";
import { activity, clientAddress } from "./activity.ts";
// Remote's HTTP server: the sign-in API (auth.ts) and the built dashboard, on one origin.
// Every /api request outside auth.ts's public routes needs a valid Remote session, so passing
// Cloudflare Access alone unlocks nothing.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { config } from "./config.ts";
import { answerCheck } from "./domain-check.ts";
import { noteLink } from "./links.ts";
import { dataDirOf } from "./server-config.ts";
import { HttpError, checkSameOrigin, cookies, direct, send, type Routes } from "./http.ts";
import { protectedRoutes as authRoutes, publicRoutes } from "./auth.ts";
import { updateRoutes } from "./update.ts";
import { mountEngine, deviceRoutes, serverRoutes, revalidate } from "./devices.ts";
import { inviteRoutes, acceptRoutes, loginRoutes } from "./invites.ts";
import { memberRoutes } from "./members.ts";
import { historyRoutes } from "./history.ts";
import { userPermissionRoutes } from "./permissions.ts";
import { ownershipRoutes } from "./ownership.ts";
import { accountRoutes, manageAccountRoutes } from "./accounts.ts";
import { powerRoutes } from "./power.ts";
import { wakeRoutes } from "./wake.ts";
import { terminalRoutes } from "./terminal.ts";
import { preferenceRoutes } from "./settings.ts";
import { filesRoutes } from "./files.ts";
import { diagnosticsRoutes } from "./diagnostics-routes.ts";
import { notificationRoutes } from "./notifications.ts";
import { load, identity, administrator, pendingApproval, sessionIsValid } from "./store.ts";

function findRoute(routes: Routes, method: string, path: string) {
  for (const [key, handler] of Object.entries(routes)) {
    const [m, pattern] = key.split(" ") as [string, string];
    if (m !== method) continue;
    const want = pattern.split("/");
    const got = path.split("/");
    if (want.length !== got.length) continue;
    const params: Record<string, string> = {};
    if (want.every((seg, i) => (seg.startsWith(":") ? ((params[seg.slice(1)] = got[i]!), got[i] !== "") : seg === got[i]))) return { handler, params };
  }
  return null;
}

// What everyone signed in may call: their own account, and everything about a device. A role says nothing about devices,
// so each of those routes checks who owns, manages or was given that one (access.ts). A demoted account keeps managing
// the devices it owns this way.
const selfService = Object.fromEntries(Object.entries(authRoutes).filter(([key]) => !["PATCH /api/profile", "PUT /api/password"].includes(key)));
const common: Routes = { ...browserRoutes, ...acceptRoutes, ...memberRoutes, ...accountRoutes, ...preferenceRoutes, ...selfService, ...terminalRoutes, ...filesRoutes, ...notificationRoutes,
  ...powerRoutes, ...wakeRoutes, ...Object.fromEntries(Object.entries(deviceRoutes).filter(([key]) => !serverRoutes.has(key))) };
// Administering the server, for the Owner and Admins only: accounts, invitations, settings, updates, history and pairing.
const administration: Routes = { ...common, ...manageAccountRoutes, ...authRoutes, ...updateRoutes, ...deviceRoutes, ...inviteRoutes, ...historyRoutes, ...userPermissionRoutes, ...ownershipRoutes, ...diagnosticsRoutes };

async function api(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") checkSameOrigin(req);
  const token = cookies(req)[config.sessionCookie];
  const data = load();
  if (pendingApproval(data, token) && !(method === "GET" && path === "/api/auth/session") &&
      !(method === "POST" && path === "/api/auth/logout")) {
    throw new HttpError(403, "Waiting for approval.", { pendingApproval: true });
  }
  const open = findRoute({ ...publicRoutes, ...loginRoutes }, method, path);
  if (open) return open.handler(req, res, open.params, url);
  const actor = identity(token, data);
  if (!actor) throw new HttpError(401, "Sign in to Remote first.");
  const route = findRoute(administrator(data, token) ? administration : common, method, path);
  if (!route) throw new HttpError(404, "Not found.");
  await route.handler(req, res, route.params, url);
  // The handler has saved its change by now: record it with the address it came from.
  if (method !== "GET" && res.statusCode < 300 && data.owner && sessionIsValid(token, data)) {
    const ip = clientAddress(req);
    if (path === "/api/profile") activity(data.owner.id, actor.name, "User", "Profile updated", "", "", ip, actor.id);
    if (path === "/api/settings") activity(data.owner.id, data.owner.name, "Settings", "Global settings updated", "", "", ip);
    if (path === "/api/update/channel") activity(data.owner.id, data.owner.name, "Settings", `Update channel set to ${load().updateChannel ?? "stable"}`, "", "", ip);
    const factor = factorChange(method, path);
    if (factor) activity(data.owner.id, actor.name, "Sign-in", factor, "", "", ip);
  }
}

/** The History text for a change to someone's own ways to sign in, or null when the request changed none. */
export function factorChange(method: string, path: string): string | null {
  if (method === "POST" && path === "/api/passkeys/verify") return "Passkey or security key added";
  if (method === "PATCH" && path.startsWith("/api/passkeys/")) return "Passkey renamed";
  if (method === "DELETE" && path.startsWith("/api/passkeys/")) return "Passkey or security key removed";
  if (method === "PUT" && path === "/api/password") return "Password changed";
  if (method === "POST" && path === "/api/totp/verify") return "Authenticator app turned on";
  if (method === "DELETE" && path === "/api/totp") return "Authenticator app turned off";
  if (/^\/api\/(passkeys|password|totp)(\/|$)/.test(path) && !path.endsWith("/options") && !path.endsWith("/setup"))
    return "Sign-in settings changed";
  return null;
}

// ---------- static files ----------

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'";

async function file(res: ServerResponse, path: string, cache: string, head: boolean) {
  const body = await readFile(path);
  res.statusCode = 200;
  res.setHeader("Content-Type", types[extname(path)] ?? "application/octet-stream");
  res.setHeader("Cache-Control", cache);
  res.end(head ? undefined : body);
}

async function staticFile(req: IncomingMessage, res: ServerResponse, path: string, dev: boolean) {
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Not allowed.");
  const head = req.method === "HEAD";
  if (path.startsWith("/assets/")) {
    const full = normalize(join(config.dist, path));
    if (!full.startsWith(join(config.dist, "assets") + sep)) throw new HttpError(404, "Not found.");
    const found = await stat(full).catch(() => null);
    if (!found?.isFile()) throw new HttpError(404, "Not found.");
    return file(res, full, dev ? "no-cache" : "public, max-age=31536000, immutable", head);
  }
  // Every other path is a page of the single-page app. It shows only sign-in until a session exists.
  return file(res, join(config.dist, "index.html"), "no-cache", head);
}

/** The key and certificate to serve HTTPS with (lan mode, tls.ts). Without them the server speaks plain HTTP. */
export type Tls = { key: string; cert: string };

export function createApp({ dev = false, tls }: { dev?: boolean; tls?: Tls } = {}): Server {
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", csp);
    let path: string;
    let url: URL;
    try {
      url = new URL(req.url ?? "/", config.origin);
      path = decodeURIComponent(url.pathname);
    } catch {
      return send(res, 400, { error: "Bad address." });
    }
    noteLink(req, dataDirOf(config.authFile), config.origin);
    try {
      if (answerCheck(req, res, path, dataDirOf(config.authFile), direct(req))) return;
      if (/^\/(?:api\/)?(?:guest|join|share|player)(?:\/|$)/i.test(path)) throw new HttpError(410, "This link is no longer supported.");
      if (path === "/api" || path.startsWith("/api/")) await api(req, res, path, url);
      else await staticFile(req, res, path, dev);
    } catch (e) {
      if (res.headersSent) return res.destroy();
      if (e instanceof HttpError) return send(res, e.status, { ...e.details, error: e.message });
      console.error("Request failed", e instanceof Error ? e.name : "Error");
      send(res, 500, { error: "Something went wrong on the server." });
    } finally {
      if (req.method !== "GET") revalidate();
    }
  };
  // An HTTPS server emits the same request, upgrade, listening and close events as an HTTP one, which is all
  // mountEngine and the WebSocket servers use.
  const server = tls ? (createTlsServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2" }, handler) as unknown as Server) : createServer(handler);
  mountEngine(server);
  return server;
}

const listen = (server: Server, host: string) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

/**
 * Listens on config.host, and on each of config.extraHosts with a second listener that hands its requests and
 * upgrades to the first, so routes, WebSockets and counts see one server. Closing the first closes the others;
 * setSecureContext on the first reaches them too.
 */
export async function startServer({ dev = false, tls }: { dev?: boolean; tls?: Tls } = {}): Promise<Server> {
  const server = createApp({ dev, tls });
  await listen(server, config.host);
  const extra: Server[] = [];
  try {
    for (const host of config.extraHosts) {
      const opts = { key: tls?.key, cert: tls?.cert, minVersion: "TLSv1.2" as const };
      const next = tls ? (createTlsServer(opts) as unknown as Server) : createServer();
      next.on("request", (req, res) => server.emit("request", req, res));
      next.on("upgrade", (req, socket, head) => server.emit("upgrade", req, socket, head));
      await listen(next, host);
      extra.push(next);
    }
  } catch (e) {
    for (const s of [server, ...extra]) s.close();
    throw e;
  }
  if (extra.length) {
    server.once("close", () => extra.forEach((s) => { s.close(); s.closeAllConnections?.(); }));
    const own = (server as unknown as { setSecureContext?: (o: object) => void }).setSecureContext?.bind(server);
    if (own) (server as unknown as { setSecureContext: (o: object) => void }).setSecureContext = (o: object) => {
      own(o);
      for (const s of extra) (s as unknown as { setSecureContext: (o: object) => void }).setSecureContext(o);
    };
  }
  return server;
}
