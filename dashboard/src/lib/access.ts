import type { Access, Role } from "./types";

export const accessModes = ["full", "user", "view"] as const;
export const defaultConnectAccess = "view";

export const accessLabel: Record<Access, string> = {
  full: "Administrative",
  user: "Control",
  view: "View only",
};

/** The Owner and Admins administer: users, devices, sessions and settings. Users only use the devices they were given. */
export const isAdmin = (me: { role?: Role } | null | undefined) => me?.role === "Owner" || me?.role === "Admin";

/** The one Owner. Only the Owner changes roles and hands ownership on. */
export const isOwner = (me: { role?: Role } | null | undefined) => me?.role === "Owner";

/** The labels for what a User can be given: Control (mouse and keyboard) or View only. Elevated keys are a separate switch. */
export const userAccessLabel: Record<"user" | "view", string> = { user: "Control", view: "View only" };

export function isAccess(value: unknown): value is Access {
  return value === "full" || value === "user" || value === "view";
}

export function accessAtMost(access: Access, maximum: Access) {
  return accessModes.indexOf(access) >= accessModes.indexOf(maximum);
}

/** What a plain Connect asks for: Control, or View only where that is all this person has on the device. */
export function mainAccess(allowed: Access): Access {
  return allowed === "view" ? "view" : "user";
}

/**
 * The other modes worth offering beside Connect. Administrative only when the computer says Remote Connect runs with
 * administrator rights, because without them it can't do more than Control.
 */
export function otherAccess(device: { access: Access; health?: { adminInput?: boolean } }): Access[] {
  return accessModes.filter(a => a !== mainAccess(device.access) && accessAtMost(a, device.access) && (a !== "full" || device.health?.adminInput === true));
}
