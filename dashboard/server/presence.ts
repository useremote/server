// What a device's owner hears about it going offline and coming back. A short drop (a restart of the server, an app
// update, a Wi-Fi hiccup) says nothing: only a device that stays away is announced, with the time it really went, and it
// is announced as back only after that. The last thing each owner was told is kept with the notifications.
import { load, authStamp, type AuthData } from "./store.ts";
import { dropNotes, latestNote, notify, presenceMemory, remember, renameNotes } from "./notifications.ts";
import { testValue } from "./testing.ts";

/** How long a device may be away before its owner hears about it. */
export const GRACE_MS = Number(testValue("PRESENCE_GRACE_MS")) || 2 * 60_000;
const PRESENCE = "presence:";

/** `told`: whether the owner last heard it is online. `away`: since when it has no connection. */
type Seen = { told: boolean; away?: number; name: string };
let memory: Map<string, Seen> | undefined;
/** The account file the devices were last compared with. */
let compared: string | undefined;

/** Read once. After a restart every device starts away, and those that don't come back in time are announced. */
function devices(): Map<string, Seen> {
  if (memory) return memory;
  memory = new Map();
  const now = Date.now();
  for (const [id, seen] of Object.entries(presenceMemory()))
    if (seen && typeof seen.told === "boolean") memory.set(id, { told: seen.told, name: String(seen.name ?? ""), away: seen.told ? now : Number(seen.away) || now });
  return memory;
}
const keep = () => remember(Object.fromEntries(devices()));

/** Files from before this was kept say it in the title of the device's last item. */
function fromNote(id: string, name: string): Seen | undefined {
  const note = latestNote(PRESENCE + id);
  if (!note) return undefined;
  const told = !note.title.endsWith(" is offline");
  return { told, name, away: told ? Date.now() : note.createdAt };
}

/** "3 hours", "2 days", "5 minutes". */
function duration(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const [n, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

const find = (d: AuthData, id: string) => d.devices.find(x => x.id === id);

/** The device's app connected, or its last connection closed. */
export function presence(id: string, online: boolean) {
  try {
    const d = load();
    const device = find(d, id);
    if (!d.owner || !device) return;
    const known = devices();
    const seen = known.get(id) ?? fromNote(id, device.name);
    if (!seen) {
      // The first connection after pairing: its owner has just added it and is looking at it.
      if (online) known.set(id, { told: true, name: device.name });
    } else {
      known.set(id, seen);
      if (!online) { if (seen.told) seen.away = Date.now(); }
      else {
        if (!seen.told) notify([device.ownerId], { kind: "presence", key: PRESENCE + id, deviceId: id, title: `${device.name} is online again`,
          body: seen.away ? `It was offline for ${duration(Date.now() - seen.away)}.` : undefined });
        seen.told = true;
        seen.name = device.name;
        delete seen.away;
      }
    }
    keep();
  } catch { /* the account file is busy: presence is not worth failing for */ }
}

/** Runs with every pass over the devices (devices.ts revalidate): announces who stayed away, and follows renamed and removed devices. */
export function sweepPresence() {
  const known = devices();
  const now = Date.now();
  const due = [...known].filter(([, seen]) => seen.told && seen.away !== undefined && now - seen.away >= GRACE_MS);
  const stamp = authStamp();
  if (!due.length && stamp === compared) return;
  try {
    const d = load();
    // No owner means the account file is missing or new: that says nothing about these devices.
    if (!d.owner) return;
    if (stamp !== compared) {
      let changed = false;
      const ids = new Set(d.devices.map(x => x.id));
      dropNotes(n => n.kind === "presence" && !!n.deviceId && !ids.has(n.deviceId));
      for (const device of d.devices) {
        // Devices from before this was kept.
        const old = known.has(device.id) ? undefined : fromNote(device.id, device.name);
        if (old) { known.set(device.id, old); changed = true; }
        const seen = known.get(device.id);
        if (!seen || seen.name === device.name) continue;
        if (seen.name) renameNotes(PRESENCE + device.id, seen.name, device.name);
        seen.name = device.name;
        changed = true;
      }
      for (const id of known.keys()) if (!ids.has(id)) { known.delete(id); changed = true; }
      if (changed) keep();
      compared = stamp;
    }
    for (const [id, seen] of due) {
      const device = find(d, id);
      if (!device) continue;
      seen.told = false;
      notify([device.ownerId], { kind: "presence", key: PRESENCE + id, deviceId: id, title: `${device.name} is offline` }, seen.away);
      keep();
    }
  } catch { /* the account file is busy or unreadable: the next pass tries again */ }
}
