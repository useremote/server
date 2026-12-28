// What a session may do on a device, and the routes that share a device and change what people have on it.
// Who reaches and manages a device is decided in access.ts. This module adds what narrows it:
// - Control or View only per grant, with clipboard sync, file transfers and the terminal turned on one by one. File
//   transfers and the terminal need Control: refused on a View only grant, and ignored when they are stored on one.
// - Administrative access (elevated keys) for the device's owner, and for the Owner and Admins it was shared with.
// - The device's privacy settings, which limit every session on it, its owner's included.
// A stream's mode is chosen per session and is never above what the person has now.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { cookies, HttpError, jsonBody, send, type Routes } from "./http.ts";
import {
  accessEnd, active, administrator, approved, identity, memberAccount, memberLabel, ownerUserId, pendingApproval, requireStepUp, roleOf, update,
  type Access, type AuthData, type Grant, type MemberRole, type Person,
} from "./store.ts";
import { grantFor, grantPermissions, held, isAccess, lower, manages, mayShare, NEEDS_CONTROL, NO_PERMISSIONS, owns, PERMISSION_KEYS, rank, standing, type Held, type Permissions } from "./access.ts";
import { config } from "./config.ts";
import { activity, clientAddress } from "./activity.ts";
import { mayManage } from "./accounts.ts";

/** Device-wide privacy: false blocks the capability for every session on the device. */
export type Privacy = { clipboard: boolean; files: boolean; audio: boolean; elevated: boolean };
export type DevicePolicy = { requireApproval: boolean; privacy: Privacy };
/** What a session may do. Input covers keyboard and mouse; elevated is Ctrl+Alt+Del and other attention keys. */
export type Capabilities = { input: boolean; elevated: boolean; displays: boolean; clipboard: boolean; files: boolean; audio: boolean };

export const defaultPolicy = (): DevicePolicy => ({ requireApproval: false, privacy: { clipboard: true, files: true, audio: true, elevated: true } });
const PRIVACY_KEYS = ["clipboard", "files", "audio", "elevated"] as const;
/** The longest a person's access may be set to run: a year. */
const MAX_ACCESS_MINUTES = 365 * 24 * 60;

export function policy(d: AuthData, deviceId: string): DevicePolicy {
  const raw = d.devicePolicies?.[deviceId];
  const base = defaultPolicy();
  if (!raw) return base;
  const privacy = { ...base.privacy };
  for (const key of PRIVACY_KEYS) if (typeof raw.privacy?.[key] === "boolean") privacy[key] = raw.privacy[key];
  return { requireApproval: raw.requireApproval === true, privacy };
}

/** What whoever holds this session has on the device now. */
export function heldBy(d: AuthData, token: string | undefined, deviceId: string): Held | undefined {
  return held(d, identity(token, d)?.id, deviceId);
}

/** The highest mode this browser session may stream in now, or undefined for none. */
export const maxAccess = (d: AuthData, token: string | undefined, deviceId: string): Access | undefined => heldBy(d, token, deviceId)?.access;

/** Whether this session has Administrative access: the computer runs its files and engine without the User's limits. */
export const fullAccess = (d: AuthData, token: string | undefined, deviceId: string) => maxAccess(d, token, deviceId) === "full";

/** Whether whoever holds this session manages the device. */
export const managesDevice = (d: AuthData, token: string | undefined, deviceId: string) => manages(d, identity(token, d)?.id, deviceId);

/** When this session's right to stream in `mode` ends by the clock (ms). */
export function accessUntil(d: AuthData, token: string | undefined, deviceId: string, mode: Access): number {
  const mine = heldBy(d, token, deviceId);
  // A device paired for a limited time ends for everyone.
  return mine && rank(mine.access) >= rank(mode) ? Math.min(mine.until, d.devices.find(x => x.id === deviceId)?.expiresAt ?? Infinity) : 0;
}

/** The extra permissions a session has on the device. */
export function permissionsFor(d: AuthData, token: string | undefined, deviceId: string): Permissions {
  return heldBy(d, token, deviceId)?.permissions ?? { ...NO_PERMISSIONS };
}

/** Capabilities of a session in `mode`: the person's permissions, limited by the device's privacy. */
export function capabilities(d: AuthData, token: string | undefined, deviceId: string, mode: Access): Capabilities {
  const { privacy } = policy(d, deviceId);
  const granted = permissionsFor(d, token, deviceId);
  const control = mode !== "view";
  return {
    input: control,
    elevated: mode === "full" && granted.elevated && privacy.elevated,
    displays: true,
    // Clipboard writes, file transfers and elevated keys act on the computer, so they need control.
    clipboard: control && granted.clipboard && privacy.clipboard,
    files: control && granted.files && privacy.files,
    audio: privacy.audio,
  };
}

/**
 * Whether this session may open a terminal on the device: with the terminal permission and Control. Like the file
 * manager, a terminal can't ask first, so on a device that asks for approval per connection only its managers have one.
 */
export function mayTerminal(d: AuthData, token: string | undefined, deviceId: string): boolean {
  const mine = heldBy(d, token, deviceId);
  return !!mine && mine.permissions.terminal && (!policy(d, deviceId).requireApproval || managesDevice(d, token, deviceId));
}

/** Whether one viewer line may pass, on top of the engine's own allowedInput check. */
export function permitsLine(caps: Capabilities, line: string) {
  if (line === "attention") return caps.elevated;
  return caps.input;
}

export function permissionsBody(raw: unknown): Partial<Permissions> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "Invalid permissions.");
  const out: Partial<Permissions> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(PERMISSION_KEYS as readonly string[]).includes(key) || typeof value !== "boolean") throw new HttpError(400, "Unknown or invalid permission.");
    out[key as keyof Permissions] = value;
  }
  return out;
}

/** An end in minutes from now: null for none, undefined when the request says nothing about it. */
function untilBody(minutes: unknown): number | null | undefined {
  if (minutes === undefined || minutes === null) return minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ACCESS_MINUTES)
    throw new HttpError(400, "Choose a time from 1 minute to 1 year, or none.");
  return Date.now() + minutes * 60_000;
}

const session = (req: IncomingMessage) => cookies(req)[config.sessionCookie];

/** The signed-in, approved account. What it may do to the device or person is checked by each route. */
function actorOf(d: AuthData, token: string | undefined): Person {
  const who = identity(token, d);
  if (!who || !d.owner || pendingApproval(d, token)) throw new HttpError(401, "Sign in again.");
  return who;
}

/** The device, when this account manages it. The same answer whether or not it exists. */
function managed(d: AuthData, actorId: string, deviceId: string | undefined) {
  const device = manages(d, actorId, deviceId) ? d.devices.find(x => x.id === deviceId) : undefined;
  if (!device) throw new HttpError(403, "You don't manage this device.");
  return device;
}

type Change = { access?: Access; permissions?: Partial<Permissions>; until?: number | null };

/**
 * Gives a person access to a device or changes what they have on it, inside an update. Every route that touches a grant
 * comes through here, so the rule holds for all of them:
 * - nobody changes their own access, or the device owner's, which is not a grant;
 * - only someone above a manager changes what that manager has: the device's owner;
 * - an edit that widens anything, in access, permissions or time, leaves at most what the actor holds themselves, all of
 *   it counted, and needs a fresh confirmation. An edit that only narrows may leave more, given by someone else;
 * - Administrative access goes only to the Owner and Admins.
 */
function setGrant(d: AuthData, token: string | undefined, actorId: string, deviceId: string, accountId: string, change: Change): string {
  const device = managed(d, actorId, deviceId);
  const mine = held(d, actorId, deviceId)!;
  if (!approved(d, accountId)) throw new HttpError(404, "Choose someone with an account.");
  if (accountId === actorId) throw new HttpError(403, "You can't change your own access.");
  if (accountId === device.ownerId) throw new HttpError(403, "The device's owner always has access to it.");
  const before = grantFor(d, accountId, deviceId);
  if (before && standing(d, actorId, deviceId) <= standing(d, accountId, deviceId)) throw new HttpError(403, "Only the device's owner can change this person's access.");
  const had = before && held(d, accountId, deviceId);
  const access = change.access ?? before?.access;
  if (!access) throw new HttpError(400, "Choose an access level.");
  const wanted = change.permissions ?? {};
  if (access === "full" && roleOf(d, accountId) === "User") throw new HttpError(400, "Administrative access is for the Owner and Admins.");
  if (wanted.elevated && access !== "full") throw new HttpError(400, "Elevated keys come with Administrative access.");
  if (access === "view" && NEEDS_CONTROL.some(k => wanted[k])) throw new HttpError(400, "File transfers and the terminal need Control access.");
  // Moving to View only drops what needs Control, so it doesn't come back by itself with Control later.
  const permissions = grantPermissions({ access, permissions: { ...(before ? grantPermissions(before) : NO_PERMISSIONS), ...wanted } });
  let until = change.until === undefined ? before?.expiresAt ?? null : change.until;
  const wider = !had || rank(access) > rank(had.access) || PERMISSION_KEYS.some(k => permissions[k] && !had.permissions[k]) || (until ?? Infinity) > (before!.expiresAt ?? Infinity);
  if (wider) {
    if (!mayShare(d, actorId, deviceId, access, permissions)) throw new HttpError(403, "You can't give more access than you have.");
    // Access given by someone whose own access ends doesn't outlast it.
    if ((until ?? Infinity) > mine.until) until = mine.until;
    requireStepUp(d, token);
  }
  const grant: Grant = { id: before?.id ?? randomBytes(16).toString("hex"), userId: accountId, deviceId, access, permissions, expiresAt: until, inviteUntil: Date.now(), accepted: true };
  // It also answers a request still waiting for approval.
  d.grants = [...d.grants.filter(g => g.userId !== accountId || g.deviceId !== deviceId), grant];
  return [access === "full" ? "Administrative" : access === "user" ? "Control" : "View only", ...PERMISSION_KEYS.filter(k => k !== "elevated" && permissions[k])].join(", ");
}

/** Ends a person's access to a device, inside an update: a manager's by its owner, anyone else's by a manager, your own by you. */
function endGrant(d: AuthData, actorId: string, deviceId: string, accountId: string) {
  const own = actorId === accountId;
  if (!own) managed(d, actorId, deviceId);
  if (owns(d, accountId, deviceId)) throw new HttpError(403, "The device's owner always has access to it.");
  const theirs = d.grants.filter(g => g.userId === accountId && g.deviceId === deviceId);
  if (!theirs.length) throw new HttpError(own ? 403 : 404, own ? "You don't have access to this device." : "This person has no access to this device.");
  if (!own && standing(d, actorId, deviceId) <= standing(d, accountId, deviceId)) throw new HttpError(403, "Only the device's owner can change this person's access.");
  d.grants = d.grants.filter(g => !theirs.includes(g));
}

/** Changes a role and nothing else: it gives no device access. A User has Control at most, now and after a later promotion. */
function applyRole(d: AuthData, id: string, role: MemberRole) {
  const account = memberAccount(d, id)!;
  if (role === "Admin") { account.role = "Admin"; return; }
  delete account.role;
  for (const g of d.grants) if (g.userId === id) {
    if (g.access === "full") g.access = "user";
    g.permissions = { ...g.permissions, elevated: false };
  }
}

/** Routes about one device, for whoever manages or owns it, whatever their role. */
export const devicePermissionRoutes: Routes = {
  "PUT /api/devices/:id/people/:accountId": async (req, res, params) => {
    const body = await jsonBody<{ access?: unknown; permissions?: unknown; expiresInMinutes?: unknown }>(req);
    if (body.access !== undefined && !isAccess(body.access)) throw new HttpError(400, "Choose an access level.");
    const change: Change = { access: body.access as Access | undefined, permissions: permissionsBody(body.permissions), until: untilBody(body.expiresInMinutes) };
    const token = session(req);
    const done = update(d => {
      const actor = actorOf(d, token);
      const what = setGrant(d, token, actor.id, params.id!, params.accountId!, change);
      return { journal: d.owner!.id, actor, what, label: memberLabel(d, params.accountId!), device: d.devices.find(x => x.id === params.id)!.name };
    });
    activity(done.journal, done.actor.name, "User", `Access for ${done.label}: ${done.what}`, done.device, params.id!, clientAddress(req), params.accountId!);
    send(res, 204);
  },
  "DELETE /api/devices/:id/people/:accountId": async (req, res, params) => {
    const done = update(d => {
      const actor = actorOf(d, session(req));
      endGrant(d, actor.id, params.id!, params.accountId!);
      return { journal: d.owner!.id, actor, label: memberLabel(d, params.accountId!), device: d.devices.find(x => x.id === params.id)!.name };
    });
    activity(done.journal, done.actor.name, "User", `Access removed for ${done.label}`, done.device, params.id!, clientAddress(req), params.accountId!);
    send(res, 204);
  },
  // The device's owner hands it to the server Owner or an Admin. It is the one way, besides pairing, that an account
  // gains a device without being granted it, so only its owner may, on purpose, after a fresh confirmation.
  "POST /api/devices/:id/owner": async (req, res, params) => {
    const body = await jsonBody<{ accountId?: unknown; keepAccess?: unknown }>(req);
    if (typeof body.accountId !== "string" || typeof body.keepAccess !== "boolean") throw new HttpError(400, "Choose who gets the device and whether you keep access.");
    const to = body.accountId;
    const token = session(req);
    const done = update(d => {
      const actor = actorOf(d, token);
      const device = owns(d, actor.id, params.id) ? d.devices.find(x => x.id === params.id) : undefined;
      if (!device) throw new HttpError(403, "Only the device's owner can transfer it.");
      if (to === actor.id) throw new HttpError(400, "Choose someone else.");
      if (!approved(d, to) || roleOf(d, to) === "User") throw new HttpError(409, "A device can go to the Owner or an Admin.");
      requireStepUp(d, token);
      device.ownerId = to;
      d.grants = d.grants.filter(g => g.deviceId !== device.id || (g.userId !== to && g.userId !== actor.id));
      if (body.keepAccess) {
        const access: Access = roleOf(d, actor.id) === "User" ? "user" : "full";
        d.grants.push({ id: randomBytes(16).toString("hex"), userId: actor.id, deviceId: device.id, access, permissions: { clipboard: true, files: true, elevated: access === "full", terminal: true },
          expiresAt: null, inviteUntil: Date.now(), accepted: true });
      }
      return { journal: d.owner!.id, actor, to: memberLabel(d, to), device: device.name };
    });
    activity(done.journal, done.actor.name, "Pairing", `Device transferred to ${done.to}`, done.device, params.id!, clientAddress(req), done.actor.id);
    send(res, 204);
  },
  "PUT /api/devices/:id/policy": async (req, res, params) => {
    const body = await jsonBody<{ requireApproval: unknown; privacy: Record<string, unknown> }>(req);
    const next = defaultPolicy();
    if (body.requireApproval !== undefined && typeof body.requireApproval !== "boolean") throw new HttpError(400, "Invalid approval setting.");
    next.requireApproval = body.requireApproval === true;
    if (body.privacy !== undefined) {
      if (!body.privacy || typeof body.privacy !== "object" || Array.isArray(body.privacy)) throw new HttpError(400, "Invalid privacy settings.");
      for (const [key, value] of Object.entries(body.privacy)) {
        if (!(PRIVACY_KEYS as readonly string[]).includes(key) || typeof value !== "boolean") throw new HttpError(400, "Unknown or invalid privacy setting.");
        next.privacy[key as keyof Privacy] = value;
      }
    }
    const done = update(d => {
      const actor = actorOf(d, session(req));
      const device = managed(d, actor.id, params.id);
      const before = policy(d, device.id);
      if (body.requireApproval === undefined) next.requireApproval = before.requireApproval;
      for (const key of PRIVACY_KEYS) if (body.privacy?.[key] === undefined) next.privacy[key] = before.privacy[key];
      // Narrowing needs no fresh verification. Dropping approval or allowing a blocked capability does.
      if ((before.requireApproval && !next.requireApproval) || PRIVACY_KEYS.some(k => !before.privacy[k] && next.privacy[k]))
        requireStepUp(d, session(req));
      d.devicePolicies = { ...d.devicePolicies, [device.id]: next };
      const changes = [
        before.requireApproval !== next.requireApproval && `approval ${next.requireApproval ? "required" : "not required"}`,
        ...PRIVACY_KEYS.filter(k => before.privacy[k] !== next.privacy[k]).map(k => `${k} ${next.privacy[k] ? "allowed" : "blocked"}`),
      ].filter(Boolean);
      return { owner: d.owner!, actor, device, changes };
    });
    if (done.changes.length)
      activity(done.owner.id, done.actor.name, "User", "Privacy and approval changed: " + done.changes.join(", "), done.device.name, done.device.id, clientAddress(req), done.actor.id);
    send(res, 204);
  },
};

/** For the Owner and Admins: one person's role, when their account ends, and what they have on devices the caller manages. */
export const userPermissionRoutes: Routes = {
  "PUT /api/users/:id/permissions": async (req, res, params) => {
    const body = await jsonBody<{ role?: unknown; access?: unknown; permissions?: unknown; devices?: unknown; expiresInMinutes?: unknown; grants?: unknown }>(req);
    const role = body.role;
    if (role !== undefined && role !== "Admin" && role !== "User") throw new HttpError(400, "Choose Admin or User.");
    if (body.access !== undefined && !isAccess(body.access)) throw new HttpError(400, "Choose an access level.");
    const all: Change = { access: body.access as Access | undefined, permissions: permissionsBody(body.permissions) };
    const devices = body.devices as string[] | undefined;
    if (devices !== undefined && (!Array.isArray(devices) || devices.length > 500 || devices.some(x => typeof x !== "string"))) throw new HttpError(400, "Choose devices.");
    const until = untilBody(body.expiresInMinutes);
    if (body.grants !== undefined && !Array.isArray(body.grants)) throw new HttpError(400, "Invalid device permissions.");
    const edits = ((body.grants ?? []) as unknown[]).map(raw => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "Invalid device permissions.");
      const { id, access, permissions } = raw as Record<string, unknown>;
      if (typeof id !== "string" || (access !== undefined && !isAccess(access))) throw new HttpError(400, "Invalid device permissions.");
      return { id, access: access as Access | undefined, permissions: permissionsBody(permissions) };
    });
    const token = session(req);
    const changed = update(d => {
      const actor = administrator(d, token);
      if (!actor || !d.owner) throw new HttpError(403, "Only the Owner and Admins can change people's permissions.");
      const id = params.id!;
      if (id === ownerUserId(d)) throw new HttpError(403, "The server must keep its Owner. Change their access on the device instead.");
      if (id === actor.id) throw new HttpError(403, "You can't change your own access.");
      const account = memberAccount(d, id);
      if (!account) throw new HttpError(404, "User not found.");
      if (!approved(d, id)) throw new HttpError(409, "Approve this person first.");
      if (role !== undefined && role !== roleOf(d, id)) {
        if (actor.id !== ownerUserId(d)) throw new HttpError(403, "Only the Owner can promote or demote Admins.");
        requireStepUp(d, token);
        applyRole(d, id, role);
      }
      // Only on devices the caller manages. What the person has elsewhere isn't theirs to see or change.
      const grants = () => d.grants.filter(g => g.userId === id && g.accepted && manages(d, actor.id, g.deviceId));
      if (all.access !== undefined || Object.keys(all.permissions!).length) for (const g of grants()) setGrant(d, token, actor.id, g.deviceId, id, all);
      for (const edit of edits) {
        const grant = grants().find(g => g.id === edit.id);
        if (!grant) throw new HttpError(404, "Device access not found.");
        setGrant(d, token, actor.id, grant.deviceId, id, edit);
      }
      if (devices !== undefined) {
        for (const deviceId of devices) managed(d, actor.id, deviceId);
        // Only what all their devices have in common: the dialog shows no single level or switch where they differ.
        const live = grants().filter(active);
        const template = live.length ? {
          access: live.map(g => g.access).reduce(lower),
          permissions: Object.fromEntries(PERMISSION_KEYS.map(k => [k, live.every(g => grantPermissions(g)[k])])) as Permissions,
        } : undefined;
        for (const g of grants()) if (!devices.includes(g.deviceId)) endGrant(d, actor.id, g.deviceId, id);
        for (const deviceId of new Set(devices)) {
          if (grantFor(d, id, deviceId) || owns(d, id, deviceId)) continue;
          // A new device gets what the person has on all the others, and never more than the caller has on it.
          const mine = held(d, actor.id, deviceId)!;
          const access = lower(all.access ?? template?.access ?? "user", mine.access);
          const like = template ? grantPermissions({ access, permissions: { ...template.permissions, ...all.permissions } }) : grantPermissions({ access, permissions: all.permissions });
          setGrant(d, token, actor.id, deviceId, id, { access, permissions: Object.fromEntries(PERMISSION_KEYS.map(k => [k, like[k] && mine.permissions[k]])), until: null });
        }
      }
      if (until !== undefined) {
        if (!mayManage(d, actor.id, id)) throw new HttpError(403, "Only the Owner can change when an Admin's access ends.");
        // Ending sooner narrows access. A later end or none is lasting access and needs a fresh confirmation.
        if ((until ?? Infinity) > (accessEnd(d, id) ?? Infinity)) requireStepUp(d, token);
        if (until === null) delete account.expiresAt; else account.expiresAt = until;
      }
      return { journal: d.owner.id, actor, username: account.username };
    });
    activity(changed.journal, changed.actor.name, "User", "Permissions changed", changed.username, "", clientAddress(req), params.id!);
    send(res, 204);
  },
};
