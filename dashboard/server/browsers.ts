import { activity, clientAddress } from "./activity.ts";
import { config } from "./config.ts";
import { cookies, HttpError, send, type Routes } from "./http.ts";
import { hashToken, identity, load, ownerUserId, requireStepUp, update, type AuthData } from "./store.ts";

// Never send either the cookie or its stored digest to a browser.
function browsers(data: AuthData, token: string) {
  if (!identity(token, data)) throw new HttpError(401, "Sign in again.");
  const current = hashToken(token);
  const account = data.sessions[current]!.member;
  return Object.entries(data.sessions).flatMap(([key, s]) =>
    s.member === account && s.expiresAt > Date.now() ? [{
      key, id: hashToken("browser/" + key), current: key === current, client: s.client || "Unknown browser",
      created: new Date(s.createdAt).toISOString(), expires: new Date(s.expiresAt).toISOString(),
    }] : []);
}

export const browserRoutes: Routes = {
  "GET /api/browsers": async (req, res) => {
    const token = cookies(req)[config.sessionCookie] ?? "";
    send(res, 200, browsers(load(), token).map(({ key, ...row }) => row));
  },
  "DELETE /api/browsers/:id": async (req, res, params) => {
    const token = cookies(req)[config.sessionCookie] ?? "";
    const result = update(data => {
      const target = browsers(data, token).find(b => b.id === params.id && !b.current);
      if (!target) throw new HttpError(404, "Browser session unavailable.");
      const actor = identity(token, data)!;
      // A stale or stolen owner session must not sign the owner out elsewhere. Members' other browsers aren't asked to
      // re-verify here, so this applies to the owner's sessions only.
      if (actor.id === ownerUserId(data)) requireStepUp(data, token);
      delete data.sessions[target.key];
      return { owner: data.owner!.id, actor: actor.name, client: target.client };
    });
    activity(result.owner, result.actor, "Sign-in", "Browser session revoked", result.client, "", clientAddress(req));
    send(res, 204);
  },
};
