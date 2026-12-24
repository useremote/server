// An invited member's own account settings: name and password. The Owner's are in auth.ts.
//   GET   /api/member/account    { name, username, password }
//   PATCH /api/member/profile    name
//   PUT   /api/member/password   set or change the password: the current one, or a sign-in in the last few minutes
import type { IncomingMessage } from "node:http";
import { config } from "./config.ts";
import { HttpError, cookies, jsonBody, send, text, type Routes } from "./http.ts";
import { checkNewPassword, hashPassword, verifyPassword } from "./password.ts";
import { countFailure, reserve } from "./reverify.ts";
import { hashToken, identity, load, memberAccount, recentlyVerified, update, type AuthData, type MemberAccount } from "./store.ts";

/** The signed-in member's account id and session token. The Owner has no member account. */
function signedInMember(req: IncomingMessage, d: AuthData) {
  const token = cookies(req)[config.sessionCookie];
  const id = token ? d.sessions[hashToken(token)]?.member : undefined;
  if (!token || !id || !identity(token, d)) throw new HttpError(404, "Not found.");
  return { token, id };
}

/** The member account with this id. Every account with access has one (schema 4); the id comes from a valid session. */
export function accountFor(d: AuthData, id: string): MemberAccount {
  const account = memberAccount(d, id);
  if (!account) throw new HttpError(404, "That account doesn't exist.");
  return account;
}

const view = (d: AuthData, id: string) => {
  const account = accountFor(d, id);
  return { name: account.name || account.username, username: account.username, password: account.password ? { changedAt: account.password.changedAt } : null };
};

export const memberRoutes: Routes = {
  "GET /api/member/account": async (req, res) => {
    const d = load();
    send(res, 200, view(d, signedInMember(req, d).id));
  },

  "PATCH /api/member/profile": async (req, res) => {
    const name = text((await jsonBody<{ name: string }>(req)).name);
    if (!name || name.length > 80) throw new HttpError(400, "Enter a name of up to 80 characters.");
    const result = update(d => {
      const { id } = signedInMember(req, d);
      accountFor(d, id).name = name;
      return view(d, id);
    });
    send(res, 200, result);
  },

  "PUT /api/member/password": async (req, res) => {
    const body = await jsonBody<{ current: string; next: string }>(req);
    const d0 = load();
    const { token, id } = signedInMember(req, d0);
    const before = memberAccount(d0, id)?.password?.hash;
    if (before) {
      const release = reserve("Password", id);
      try {
        if (!(await verifyPassword(typeof body.current === "string" ? body.current : "", before))) {
          countFailure("Password", id);
          throw new HttpError(401, "Your current password isn't right.");
        }
      } finally {
        release();
      }
    } else if (!recentlyVerified(d0, token)) {
      // A first password needs a fresh sign-in, as the Owner's sign-in changes do.
      throw new HttpError(403, "Sign out and sign in again before changing your sign-in details.");
    }
    const hash = await hashPassword(checkNewPassword(body.next));
    const result = update(d => {
      if (signedInMember(req, d).id !== id) throw new HttpError(401, "Sign in again.");
      const account = accountFor(d, id);
      if (account.password?.hash !== before) throw new HttpError(409, "Your password changed. Start again.");
      account.password = { hash, changedAt: new Date().toISOString() };
      // Every other browser signed in to this account signs out.
      const kept = hashToken(token);
      for (const [key, s] of Object.entries(d.sessions)) if (s.member === id && key !== kept) delete d.sessions[key];
      return view(d, id);
    });
    send(res, 200, result);
  },
};
