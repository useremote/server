// What goes when a device or an account goes. A device takes its grants and policy with it and leaves only a key that
// lets its host confirm an unpairing. An account takes its sessions, its grants and every device it owns: nobody else
// was given those devices, so they are unpaired and their credentials stop working.
import { createHash } from "node:crypto";
import { active, hashToken, memberAccount, memberLabel, ownerUserId, type AuthData, type PairedDevice } from "./store.ts";

/** The key a removed device's host proves itself with to confirm the unpairing. It opens nothing else. */
const revocationKey = (credentialHash: string) => createHash("sha256").update("remote host revocation v1\0" + credentialHash).digest("base64url");

export function deviceRevocationKey(d: AuthData, id: string): string | undefined {
  const hash = d.devices.find(device => device.id === id)?.credentialHash;
  return hash ? revocationKey(hash) : d.deviceRevocations?.[hashToken(id)];
}

/** Unpairs a device, inside an update: its credential, grants and policy go. The people who had access keep their accounts. */
export function removeDevice(d: AuthData, id: string) {
  const device = d.devices.find(x => x.id === id);
  if (!device) return;
  if (device.credentialHash) (d.deviceRevocations ??= {})[hashToken(id)] = revocationKey(device.credentialHash);
  (d.removedDevices ??= {})[id] = device.ownerId;
  d.devices = d.devices.filter(x => x.id !== id);
  d.grants = d.grants.filter(g => g.deviceId !== id);
  if (d.devicePolicies) delete d.devicePolicies[id];
}

export type RemovedAccount = { id: string; username: string; name: string; label: string; waiting: boolean; devices: PairedDevice[]; factors: number };

/** Removes a member's account and everything it owns, inside an update. The Owner can't be removed. */
export function removeAccount(d: AuthData, id: string): RemovedAccount | undefined {
  const account = memberAccount(d, id);
  if (!account || id === ownerUserId(d)) return undefined;
  const label = memberLabel(d, id);
  const devices = d.devices.filter(x => x.ownerId === id);
  for (const device of devices) removeDevice(d, device.id);
  d.grants = d.grants.filter(g => g.userId !== id);
  for (const [key, s] of Object.entries(d.sessions)) if (s.member === id) delete d.sessions[key];
  d.members = d.members!.filter(m => m.id !== id);
  return { id, username: account.username, name: account.name || account.username, label, waiting: !!account.waiting, devices,
    factors: (account.passkeys?.length ?? 0) + (account.password ? 1 : 0) + (account.totp ? 1 : 0) };
}

/** An account past its end, or one nobody approved in time. */
const accountOver = (m: NonNullable<AuthData["members"]>[number], now: number) =>
  (m.expiresAt !== undefined && m.expiresAt <= now) || (!!m.waiting && m.waiting.until <= now);

/** Whether something has ended and `expireAccess` has work to do. */
export function accessLapsed(d: AuthData, now = Date.now()): boolean {
  return !!d.members?.some(m => accountOver(m, now)) || d.grants.some(g => g.userId && !active(g)) ||
    Object.values(d.sessions).some(s => s.member !== undefined && !memberAccount(d, s.member));
}

/**
 * Removes what has ended, inside an update: accounts past their end or never approved, with the devices they own, then
 * single grants, then sessions of nobody. Returns what went, for the journal.
 */
export function expireAccess(d: AuthData, now = Date.now()) {
  const accounts = (d.members ?? []).filter(m => accountOver(m, now)).map(m => removeAccount(d, m.id)!);
  const ended = d.grants.filter(g => g.userId && !active(g));
  const grants = ended.map(g => ({ id: g.userId, label: memberLabel(d, g.userId), deviceId: g.deviceId, device: d.devices.find(x => x.id === g.deviceId)?.name ?? "", accepted: !!g.accepted }));
  d.grants = d.grants.filter(g => !ended.includes(g));
  for (const [key, s] of Object.entries(d.sessions)) if (s.member !== undefined && !memberAccount(d, s.member)) delete d.sessions[key];
  return { accounts, grants };
}
