// Changing who an account is called, and removing it. Accounts are told apart by their permanent id (store.ts), so a
// username can change and nothing that belongs to the account moves: its grants, sessions, passkeys and history stay
// attached to the id.
//
// Usernames
//   Unique, case-insensitively, across every current username (the Owner's included). A username an account gives up is
//   kept on that account in `oldUsernames`, and reserved for RESERVED_DAYS: nobody else can take it in that time, so
//   nobody can pass as the person right after they rename. The account itself may take its own old name back. Sign-in
//   only ever matches current usernames. A reservation lapses by itself; the list keeps the history.
//   PUT /api/account/username      { username }          change your own
//   PUT /api/users/:id/username    { username }          the Owner for anyone, an Admin for a User
//
// Deleting an account
//   The Owner can delete any other account, an Admin a User, and anyone their own, except the Owner, who has to transfer
//   ownership first. The account's username is typed in, and the person deleting confirms again with the strongest
//   method their own account has (requireDeletionStepUp): a passkey or security key, else a password with an authenticator
//   code, else a password. With none of these they can delete their own account on the typed username alone, and someone
//   else's only within a recent sign-in. What the deleted account has set up never matters. It ends the account's sessions
//   at once, removes its grants and its sign-in methods, and unpairs the devices it owns: their credentials stop working
//   (lifecycle.ts). History keeps what happened, with a record of the deletion and of each device.
//   DELETE /api/account            { confirm }           delete your own
//   DELETE /api/users/:id          { confirm }           the Owner any other account, an Admin a User
import type { IncomingMessage } from "node:http";
import { activity, clientAddress } from "./activity.ts";
import { config } from "./config.ts";
import { cookies, HttpError, jsonBody, send, text, type Routes } from "./http.ts";
import { removeAccount } from "./lifecycle.ts";
import { isUsername, normalizeUsername, USERNAME_HELP } from "./usernames.ts";
import {
  administrator, identity, memberAccount, ownerUserId, pendingApproval, requireDeletionStepUp, requireStepUp, roleOf,
  update, usernameOf, type AuthData, type OldUsername,
} from "./store.ts";

/** How long a username stays reserved after its account gave it up. */
export const RESERVED_DAYS = 30;
export const RESERVED_MS = RESERVED_DAYS * 86400_000;

/** The usernames the account with this id gave up. */
export function oldUsernames(d: AuthData, id: string): OldUsername[] {
  return (d.owner && ownerUserId(d) === id ? d.owner.oldUsernames : memberAccount(d, id)?.oldUsernames) ?? [];
}

/**
 * Why `username` can't be given to the account `selfId` (empty for a new account) now, or "" when it can. Not a valid
 * username, in use, or reserved by another account. An account may always take back a name of its own.
 */
export function usernameProblem(d: AuthData, username: string, selfId = "", now = Date.now()): string {
  const name = normalizeUsername(username);
  if (!isUsername(name)) return USERNAME_HELP;
  const taken = (d.owner && ownerUserId(d) !== selfId && d.owner.username.toLowerCase() === name) ||
    !!d.members?.some(m => m.id !== selfId && m.username.toLowerCase() === name);
  if (taken) return "That username is taken. Choose another.";
  const reserved = [d.owner && { id: ownerUserId(d), old: d.owner.oldUsernames }, ...(d.members ?? []).map(m => ({ id: m.id, old: m.oldUsernames }))]
    .some(a => a && a.id !== selfId && a.old?.some(o => o.username.toLowerCase() === name && o.changedAt + RESERVED_MS > now));
  if (reserved) return "That username was used by someone else recently and isn't available yet. Choose another.";
  return "";
}

/** Gives the account a new username, keeping the old one. Inside an update. Returns the names for the record. */
export function renameAccount(d: AuthData, id: string, wanted: unknown, now = Date.now()) {
  const username = normalizeUsername(wanted);
  const target = d.owner && ownerUserId(d) === id ? d.owner : memberAccount(d, id);
  if (!target) throw new HttpError(404, "That account doesn't exist.");
  if (target.username === username) throw new HttpError(400, "That is already the username.");
  const problem = usernameProblem(d, username, id, now);
  if (problem) throw new HttpError(problem === USERNAME_HELP ? 400 : 409, problem);
  const from = target.username;
  // The account's own earlier names: taking one back removes it from the list, and the one given up goes on the end.
  const old = (target.oldUsernames ?? []).filter(o => o.username !== username && o.username !== from);
  target.oldUsernames = [...old, { username: from, changedAt: now }];
  target.username = username;
  return { id, from, to: username, name: target.name };
}

/** Who may manage this account (rename or delete it): the Owner any other account, an Admin a User. Never yourself, here. */
export function mayManage(d: AuthData, actorId: string, targetId: string): boolean {
  if (!actorId || !targetId || actorId === targetId) return false;
  const actor = roleOf(d, actorId), target = roleOf(d, targetId);
  return actor === "Owner" || (actor === "Admin" && target === "User");
}

const session = (req: IncomingMessage) => cookies(req)[config.sessionCookie];

/** The signed-in, approved account. */
function signedIn(req: IncomingMessage, d: AuthData) {
  const token = session(req);
  const person = identity(token, d);
  if (!person || !d.owner || pendingApproval(d, token)) throw new HttpError(401, "Sign in again.");
  return { token: token!, person };
}

/** Removes an account, inside an update. The Owner can't be removed: transfer ownership first. */
export function deleteAccount(d: AuthData, id: string) {
  if (ownerUserId(d) === id) throw new HttpError(409, "Transfer ownership to someone else before deleting the Owner account.");
  const removed = removeAccount(d, id);
  if (!removed) throw new HttpError(404, "That account doesn't exist.");
  return removed;
}

/** The typed confirmation must be the account's own current username. */
function confirmed(d: AuthData, id: string, typed: unknown) {
  if (!typed || normalizeUsername(typed) !== usernameOf(d, id)) throw new HttpError(400, "Type the account's username to confirm.");
}

function changeUsername(req: IncomingMessage, targetId: string | undefined, wanted: unknown) {
  const done = update(d => {
    const { token, person } = signedIn(req, d);
    const own = targetId === undefined || targetId === person.id;
    if (!own) {
      if (!administrator(d, token) || !mayManage(d, person.id, targetId)) throw new HttpError(403, "You can't change this account's username.");
    }
    // Changing how people sign in, or who an account looks like, needs a recent confirmation.
    requireStepUp(d, token);
    return { journal: d.owner!.id, actor: person, ...renameAccount(d, own ? person.id : targetId!, wanted) };
  });
  const by = done.actor.id === done.id ? "" : ` by ${done.actor.name}`;
  activity(done.journal, done.actor.name, "User", `Username changed from ${done.from} to ${done.to}${by}`, done.name, "", clientAddress(req), done.id);
  return done;
}

function deleteRequest(req: IncomingMessage, targetId: string | undefined, typed: unknown) {
  const done = update(d => {
    const { token, person } = signedIn(req, d);
    const own = targetId === undefined || targetId === person.id;
    const id = own ? person.id : targetId!;
    if (own) {
      if (roleOf(d, id) === "Owner") throw new HttpError(409, "Transfer ownership to someone else before deleting your account.");
    } else if (!administrator(d, token) || !mayManage(d, person.id, id)) throw new HttpError(403, "You can't delete this account.");
    confirmed(d, id, typed);
    requireDeletionStepUp(d, token, person.id, own);
    return { journal: d.owner!.id, actor: person, own, ...deleteAccount(d, id) };
  });
  activity(done.journal, done.actor.name, "User", done.own ? "Account deleted by its owner" : "Account deleted", done.label, "", clientAddress(req), done.id);
  for (const device of done.devices)
    activity(done.journal, done.actor.name, "Pairing", `Device removed with ${done.name}'s account`, device.name, device.id, clientAddress(req));
}

/** For everyone signed in: your own account. */
export const accountRoutes: Routes = {
  "PUT /api/account/username": async (req, res) => {
    const body = await jsonBody<{ username: unknown }>(req);
    const done = changeUsername(req, undefined, body.username);
    send(res, 200, { username: done.to });
  },
  "DELETE /api/account": async (req, res) => {
    const body = await jsonBody<{ confirm: unknown }>(req);
    deleteRequest(req, undefined, body.confirm);
    send(res, 204, undefined, [`${config.sessionCookie}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`]);
  },
};

/** For the Owner and Admins: other accounts. The server checks who may manage whom again here. */
export const manageAccountRoutes: Routes = {
  "PUT /api/users/:id/username": async (req, res, params) => {
    const body = await jsonBody<{ username: unknown }>(req);
    const done = changeUsername(req, text(params.id), body.username);
    send(res, 200, { username: done.to });
  },
  "DELETE /api/users/:id": async (req, res, params) => {
    const body = await jsonBody<{ confirm: unknown }>(req);
    deleteRequest(req, text(params.id), body.confirm);
    send(res, 204);
  },
};
