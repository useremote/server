// Handing the server to someone else. There is always exactly one Owner. Only the Owner can transfer ownership, to an
// account that is already approved, after confirming it's them (a passkey, or a password and authenticator code) and by
// typing the new Owner's username. The new Owner takes over the Owner's sign-in methods and preferences, and the old
// Owner becomes an Admin with the sign-in methods and preferences the new Owner had. Each account keeps its permanent id:
// it is the id that moves between the two roles, so history, devices and grants follow the people, not the seat. Nobody
// gains or loses a device: the server changes hands, not what is on it.
//   POST /api/owner/transfer   { userId, confirm }   confirm is the new Owner's username, typed
import type { IncomingMessage } from "node:http";
import { clientAddress, activity } from "./activity.ts";
import { config } from "./config.ts";
import { cookies, HttpError, jsonBody, send, type Routes } from "./http.ts";
import { selfView } from "./auth.ts";
import { normalizeUsername } from "./usernames.ts";
import { accessEnd, approved, changeCredentials, identity, load, memberAccount, ownerIdentity, ownerUserId, pendingApproval, requireStrongStepUp, usernameOf, type AuthData } from "./store.ts";
import { text } from "./http.ts";

const session = (req: IncomingMessage) => cookies(req)[config.sessionCookie];

/** Swaps the Owner's place with the account's, inside an update. Returns the names for the record. */
export function transferOwnership(d: AuthData, id: string) {
  const owner = d.owner!;
  const target = memberAccount(d, id);
  if (!target || id === ownerUserId(d)) throw new HttpError(404, "Choose another account to hand ownership to.");
  if (!approved(d, id)) throw new HttpError(409, "That account isn't approved yet.");
  if (!target.password && !target.passkeys?.length) throw new HttpError(409, "That account has no way to sign in yet. Ask them to set a password or add a passkey first.");
  if (accessEnd(d, id) !== null) throw new HttpError(409, "That account's access ends on a date. The Owner can't have temporary access: remove it first.");
  const old = { id: ownerUserId(d), username: owner.username, oldUsernames: owner.oldUsernames, name: owner.name, passkeys: d.passkeys, password: d.password, totp: d.totp, preferences: d.ownerPreferences };
  const now = Date.now();

  // The new Owner takes the Owner's place, sign-in methods and permanent id. The server's own id stays: it keys the activity journal.
  d.owner = { id: owner.id, userId: target.id, name: target.name, username: target.username, ...(target.oldUsernames?.length ? { oldUsernames: target.oldUsernames } : {}) };
  d.passkeys = target.passkeys ?? [];
  d.password = target.password ?? null;
  d.totp = target.totp ?? null;
  d.ownerPreferences = target.preferences;

  // The old Owner becomes an Admin. Both keep the devices they own and the access they were given, and get nothing more.
  d.members = (d.members ?? []).filter(m => m.id !== id);
  d.members.push({ id: old.id, username: old.username, name: old.name, role: "Admin", createdAt: new Date(now).toISOString(),
    ...(old.oldUsernames?.length ? { oldUsernames: old.oldUsernames } : {}),
    ...(old.passkeys.length ? { passkeys: old.passkeys } : {}), ...(old.password ? { password: old.password } : {}), ...(old.totp ? { totp: old.totp } : {}),
    ...(old.preferences ? { preferences: old.preferences } : {}) });

  // The old Owner's browsers stay signed in, now as an Admin. The new Owner signs in again, as the Owner.
  for (const [key, s] of Object.entries(d.sessions)) {
    if (s.member === id) delete d.sessions[key];
    else if (s.member === undefined) s.member = old.id;
  }
  return { from: old.name, to: target.name, username: target.username, fromId: old.id, toId: target.id };
}

export const ownershipRoutes: Routes = {
  "POST /api/owner/transfer": async (req, res) => {
    const body = await jsonBody<{ userId: string; confirm: string }>(req);
    const userId = text(body.userId);
    const token = session(req);
    const d0 = load();
    const username = usernameOf(d0, userId);
    if (!username) throw new HttpError(404, "Choose another account to hand ownership to.");
    if (normalizeUsername(body.confirm) !== username) throw new HttpError(400, "Type the new Owner's username to confirm.");
    // Only the Owner, never an Admin, and only with a fresh, strong confirmation.
    if (!ownerIdentity(d0, token)) throw new HttpError(403, "Only the Owner can transfer ownership.");
    const done = changeCredentials(d0.revision, d => {
      if (!ownerIdentity(d, token)) throw new HttpError(403, "Only the Owner can transfer ownership.");
      if (pendingApproval(d, token)) throw new HttpError(403, "Waiting for approval.");
      // Handing over the server can't be undone by the old Owner: a passkey or an authenticator code, never a password alone.
      requireStrongStepUp(d, token);
      return { journal: d.owner!.id, ...transferOwnership(d, userId) };
    });
    activity(done.journal, done.from, "User", "Ownership transferred", done.to, "", clientAddress(req), done.fromId);
    const after = load();
    const me = identity(token, after);
    send(res, 200, { me: me ? selfView(after, me, token) : null });
  },
};

