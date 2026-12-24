// Shared sessions: one controller and any number of View only participants watch one host stream (devices.ts).
import type { Standing } from "./access.ts";

/** Whether a participant controls the shared stream or watches it. */
export type Seat = "control" | "view";

/** The stream's last color format (record type 6) and display (type 4), which a joining viewer is told at once. */
export type Media = { color?: Buffer; display?: Buffer };

/**
 * Whether a controller who turned off more viewers keeps this person out: anyone of the same standing on the device or
 * lower (access.ts). A manager still joins someone who was only given access, and the device's owner joins everyone. It
 * never lets in anyone otherwise refused.
 */
export function blocks(blocker: Standing, joiner: Standing) {
  return joiner <= blocker;
}

/** Whether a person with the standing `joiner` may take the control seat from a holder who only watches. */
export function mayTakeIdleSeat(holder: Standing, joiner: Standing) {
  return joiner >= holder;
}
