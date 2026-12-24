// The owner's view of Remote Server's checks (diagnostics.ts) from the dashboard:
//   GET  /api/diagnostics      { generatedAt, checks: Check[] }. Owner only, any valid owner session.
//   POST /api/diagnostics/fix  { id } runs one of SAFE_FIXES and answers { message, checks }. Owner only, after a recent
//                              confirmation (requireStepUp, as history deletion asks), recorded in the activity journal.
// Fixes that need administrator rights, a restart or change how the server is reached are only offered in the Remote
// Server app and CLI on the server computer.
import type { IncomingMessage } from "node:http";
import { activity, clientAddress } from "./activity.ts";
import { config } from "./config.ts";
import { applyFix, FixError, runDiagnostics, SAFE_FIXES, type Context } from "./diagnostics.ts";
import { cookies, HttpError, jsonBody, send, type Routes } from "./http.ts";
import { dataDirOf } from "./server-config.ts";
import { identity, load, ownerUserId, requireStepUp, sessionIsValid } from "./store.ts";

const startedAt = new Date().toISOString();
let reload: ((cert: { key: string; cert: string }) => void) | undefined;

/** main.ts registers how a reissued certificate is put in use without a restart. */
export function onCertificateReissued(fn: (cert: { key: string; cert: string }) => void) {
  reload = fn;
}

function owner(req: IncomingMessage) {
  const token = cookies(req)[config.sessionCookie];
  const d = load();
  if (!d.owner || !sessionIsValid(token, d) || identity(token, d)?.id !== ownerUserId(d)) throw new HttpError(403, "Only the owner can see server diagnostics.");
  return { d, token, owner: d.owner };
}

const context = (): Context => ({
  authFile: config.authFile,
  dataDir: dataDirOf(config.authFile),
  env: process.env,
  running: { pid: process.pid, startedAt, origin: config.origin, listen: `${config.host}:${config.port}` },
  inServer: true,
  version: config.version,
});

export const diagnosticsRoutes: Routes = {
  "GET /api/diagnostics": async (req, res) => {
    owner(req);
    send(res, 200, { generatedAt: new Date().toISOString(), checks: await runDiagnostics(context()) });
  },
  "POST /api/diagnostics/fix": async (req, res) => {
    const { d, token, owner: me } = owner(req);
    requireStepUp(d, token);
    const { id } = await jsonBody<{ id: string }>(req);
    if (typeof id !== "string" || !(SAFE_FIXES as readonly string[]).includes(id))
      throw new HttpError(400, "That fix needs Remote Server on the server computer.");
    let message: string;
    try {
      message = await applyFix(context(), id, reload);
    } catch (e) {
      if (e instanceof FixError) throw new HttpError(409, e.message);
      throw e;
    }
    activity(me.id, me.name, "Settings", `Server repair: ${id}`, "", "", clientAddress(req));
    send(res, 200, { message, checks: await runDiagnostics(context()) });
  },
};
