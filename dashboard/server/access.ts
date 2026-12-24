// The one rule for who reaches a device and what they may do with it.
//
// You reach a device because you paired it, or because someone who manages it shared it with you. A role never gives
// access: the server Owner and Admins reach only the devices they own or were given, like anyone else.
//   owns      paired it, or received it from its owner (PairedDevice.ownerId)
//   manages   owns it, or is the Owner or an Admin with access to it
//   shares    a manager, and at most the access, permissions and time they hold themselves
// The server Owner may also remove any device and end any session (devices.ts), which needs no access to it.
// Everything about a device asks this module. Administering the server (accounts, settings, updates) is by role: store.ts.
import { active, approved, isAdministrator, ownerUserId, roleOf, type Access, type AuthData, type Grant } from "./store.ts";

export const ACCESS: readonly Access[] = ["view", "user", "full"];
export const rank = (access: Access) => ACCESS.indexOf(access);
export const isAccess = (value: unknown): value is Access => typeof value === "string" && (ACCESS as readonly string[]).includes(value);
export const lower = (a: Access, b: Access) => (rank(a) <= rank(b) ? a : b);

/** What a person may do besides watching and control. `elevated` (elevated keys) comes with Administrative access and nothing else. */
export type Permissions = { clipboard: boolean; files: boolean; elevated: boolean; terminal: boolean };
export type PermissionKey = keyof Permissions;
export const PERMISSION_KEYS = ["clipboard", "files", "elevated", "terminal"] as const;
/** The permissions that act on the computer beyond watching it: they need Control. */
export const NEEDS_CONTROL = ["files", "elevated", "terminal"] as const;
export const NO_PERMISSIONS: Readonly<Permissions> = { clipboard: false, files: false, elevated: false, terminal: false };
const EVERY_PERMISSION: Readonly<Permissions> = { clipboard: true, files: true, elevated: true, terminal: true };

/** The switches of a grant. Everything is off unless the grant says otherwise, and View only has none that need Control. */
export function grantPermissions(g: Pick<Grant, "access" | "permissions">): Permissions {
  const own = g.permissions ?? {};
  const control = g.access !== "view";
  return { clipboard: own.clipboard === true, files: control && own.files === true, elevated: g.access === "full", terminal: control && own.terminal === true };
}

/** The approved, current grant of an account on a device. */
export function grantFor(d: AuthData, accountId: string, deviceId: string): Grant | undefined {
  return accountId && deviceId ? d.grants.find(g => g.accepted && g.deviceId === deviceId && g.userId === accountId && active(g)) : undefined;
}

/** What an account has on a device, and until when (ms, Infinity for no end). */
export type Held = { access: Access; permissions: Permissions; until: number };

/** What this account has on the device now, or undefined for nothing. Every check of device access starts here. */
export function held(d: AuthData, accountId: string | undefined, deviceId: string | undefined): Held | undefined {
  if (!accountId || !approved(d, accountId)) return undefined;
  const device = d.devices.find(x => x.id === deviceId);
  if (!device) return undefined;
  const account = d.members?.find(m => m.id === accountId)?.expiresAt ?? Infinity;
  if (device.ownerId === accountId) return { access: "full", permissions: { ...EVERY_PERMISSION }, until: account };
  const grant = grantFor(d, accountId, device.id);
  if (!grant) return undefined;
  // Administrative access is for Admins and the Owner, whatever is stored.
  const access = roleOf(d, accountId) === "User" ? lower("user", grant.access) : grant.access;
  return { access, permissions: grantPermissions({ access, permissions: grant.permissions }), until: Math.min(account, grant.expiresAt ?? Infinity) };
}

/** Paired the device, or received it from its owner. A demoted account keeps the devices it owns. */
export function owns(d: AuthData, accountId: string | undefined, deviceId: string | undefined): boolean {
  return !!accountId && approved(d, accountId) && d.devices.some(x => x.id === deviceId && x.ownerId === accountId);
}

/** May change the device, share it and answer its requests: its owner, or the Owner or an Admin with access to it. */
export function manages(d: AuthData, accountId: string | undefined, deviceId: string | undefined): boolean {
  if (!accountId) return false;
  return owns(d, accountId, deviceId) || (roleOf(d, accountId) !== "User" && !!held(d, accountId, deviceId));
}

/** The standing of an account on a device: 2 its owner, 1 a manager, 0 anyone else. */
export type Standing = 0 | 1 | 2;
export function standing(d: AuthData, accountId: string | undefined, deviceId: string | undefined): Standing {
  return owns(d, accountId, deviceId) ? 2 : manages(d, accountId, deviceId) ? 1 : 0;
}

/**
 * Whether `actor` may end `target`'s session on the device: their own, anyone's for the server Owner, and for a
 * manager those of people who stand below them on this device.
 */
export function mayEnd(d: AuthData, actor: string | undefined, target: string, deviceId: string): boolean {
  if (!actor || !approved(d, actor)) return false;
  return actor === target || actor === ownerUserId(d) || standing(d, actor, deviceId) > standing(d, target, deviceId);
}

/** Whether `actor` may give someone this much of the device: they manage it and hold all of it themselves. */
export function mayShare(d: AuthData, actor: string | undefined, deviceId: string, access: Access, permissions: Partial<Permissions> = {}): boolean {
  const mine = manages(d, actor, deviceId) ? held(d, actor, deviceId) : undefined;
  return !!mine && rank(access) <= rank(mine.access) && PERMISSION_KEYS.every(k => permissions[k] !== true || mine.permissions[k]);
}

/** Every account that manages the device now: who approves, helps and is told. */
export function managersOf(d: AuthData, deviceId: string): string[] {
  return [ownerUserId(d), ...(d.members ?? []).map(m => m.id)].filter(id => manages(d, id, deviceId));
}

/**
 * Unclaimed invitations that can no longer be used are gone the moment they stop working, on every load, so no request
 * sees them: links past their ten minutes, links whose maker can no longer invite, and Admin links whose maker is no
 * longer the Owner. A device drops out of a link as soon as its maker could no longer share it. The next save writes
 * the result.
 */
export function dropDeadInvites(data: AuthData, now = Date.now()): AuthData {
  const grants = data.grants;
  if (!grants.some(g => g.digest && !g.userId)) return data;
  data.grants = grants.filter(g => {
    if (!g.digest || g.userId) return true;
    if (g.inviteUntil <= now || !g.createdBy) return false;
    if (g.role === "Admin" ? g.createdBy !== ownerUserId(data) : !isAdministrator(data, g.createdBy)) return false;
    return !g.deviceId || mayShare(data, g.createdBy, g.deviceId, g.access, grantPermissions(g));
  });
  return data;
}
