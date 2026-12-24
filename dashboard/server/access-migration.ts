// Data schema 4 to 5: access to a device comes from pairing it or from a grant, never from a role (access.ts). Before,
// the Owner and every Admin reached every device. Each step here keeps or narrows what an account could reach on devices
// it doesn't own:
// - a device keeps its owner, demoted to User or not: whoever paired it manages it. One with no owner, or whose owner's
//   account is gone, belongs to the Owner;
// - an Admin gets a grant on each of the Owner's devices, for the access they had there by role. Their grants on
//   anyone else's devices, and on their own, go;
// - the Owner no longer reaches devices others paired, except by name, until they share them;
// - a User's grants stay as they are. "All devices, now and later" ends: they keep today's;
// - temporary permissions, which no page ever made, end;
// - when an account ends, and whether it waits for approval, moves from its grants to the account.
import { randomBytes } from "node:crypto";

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(obj) : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

/** Changes the parsed account file in place (data-dir.ts backs it up first). Returns what to say about it. */
export function migrateAccess(data: Json, now = Date.now()): { notes: string[] } {
  const owner = obj(data.owner) ? str(data.owner.userId) || str(data.owner.id) : "";
  const members = list(data.members);
  const devices = list(data.devices);
  let grants = list(data.grants);
  const admins = new Set(members.filter(m => m.role === "Admin").map(m => str(m.id)));
  const known = new Set(members.map(m => str(m.id)));
  const current = (g: Json) => (g.expiresAt === null || g.expiresAt === undefined || Number(g.expiresAt) > now) && (g.accepted === true || Number(g.inviteUntil) > now);

  // Unclaimed links last ten minutes and name devices by the old rules.
  grants = grants.filter(g => known.has(str(g.userId)) && current(g));

  // An account ends when its last grant does, and waits while none of its grants was accepted. One with none is gone.
  const kept = members.filter(m => {
    const mine = grants.filter(g => g.userId === m.id);
    if (!mine.length) return false;
    const accepted = mine.filter(g => g.accepted === true);
    if (accepted.length) {
      const ends = accepted.map(g => num(g.expiresAt));
      if (ends.every(e => e !== undefined)) m.expiresAt = Math.max(...ends as number[]);
      for (const g of accepted) if (g.expiresAt === m.expiresAt) g.expiresAt = null;
    } else {
      const hours = num(mine.find(g => g.hours)?.hours), createdBy = str(mine[0]!.createdBy);
      m.waiting = { until: Math.max(...mine.map(g => Number(g.inviteUntil))), ...(hours ? { hours } : {}), ...(createdBy ? { createdBy } : {}) };
      for (const g of mine) delete g.hours;
    }
    return true;
  });
  const accounts = new Set(kept.map(m => str(m.id)));
  const waiting = new Set(kept.filter(m => m.waiting).map(m => str(m.id)));

  let adopted = 0;
  for (const device of devices) {
    const by = str(device.ownerId);
    if (by === owner || (accounts.has(by) && !waiting.has(by))) continue;
    device.ownerId = owner;
    adopted++;
  }
  const ownerOf = new Map(devices.map(d => [str(d.id), str(d.ownerId)]));

  grants = grants.filter(g => {
    const deviceOwner = ownerOf.get(str(g.deviceId));
    // Placeholders kept a person listed without a device: the account stands by itself now.
    if (deviceOwner === undefined || deviceOwner === g.userId) return false;
    return !admins.has(str(g.userId)) || deviceOwner === owner;
  });
  for (const g of grants) {
    delete g.allDevices;
    if (!admins.has(str(g.userId)) || g.accepted !== true) continue;
    g.access = "full";
    g.permissions = { clipboard: true, files: true, elevated: true, terminal: true };
  }
  for (const id of admins) {
    if (!accounts.has(id) || waiting.has(id)) continue;
    for (const device of devices) {
      if (device.ownerId !== owner) continue;
      const mine = grants.find(g => g.userId === id && g.deviceId === device.id && g.accepted === true);
      // An Admin reached the device until their account ended, whatever a single grant said.
      if (mine) { mine.expiresAt = null; continue; }
      grants = grants.filter(g => g.userId !== id || g.deviceId !== device.id);
      grants.push({ id: randomBytes(16).toString("hex"), userId: id, deviceId: device.id, access: "full", permissions: { clipboard: true, files: true, elevated: true, terminal: true },
        expiresAt: null, inviteUntil: now, accepted: true });
    }
  }

  const sessions = obj(data.sessions) ? data.sessions : {};
  for (const [hash, s] of Object.entries(sessions)) if (!obj(s) || (s.member !== undefined && !accounts.has(str(s.member)))) delete sessions[hash];

  // Server policies and each device's shared one record, and tidying the devices could delete the server's.
  const policies = obj(data.policies) ? data.policies : {};
  data.devicePolicies = Object.fromEntries(Object.entries(policies).filter(([id, p]) => ownerOf.has(id) && obj(p)));
  data.policies = typeof policies.adminsAddDevices === "boolean" ? { adminsAddDevices: policies.adminsAddDevices } : {};
  delete data.overrides;
  Object.assign(data, { members: kept, devices, grants, sessions });

  const others = devices.filter(d => d.ownerId !== owner).length;
  const notes = ["Access to a device now comes from pairing it or from being given it. Admins keep their access to the Owner's devices."];
  if (others) notes.push(`${others} device(s) paired by someone else are now theirs to share. The Owner sees their names and can remove them.`);
  if (adopted) notes.push(`${adopted} device(s) whose owner has no account now belong to the Owner.`);
  return { notes };
}
