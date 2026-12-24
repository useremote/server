// Size and orientation of one display, in plain data. Pure, so Node tests can drive it.
//
// The sizes on offer are landscape. A display that is turned upright takes the same size turned: 2560 x 1440 on a
// portrait display is 1440 by 2560. A physical monitor's own mode is never changed from here: the stream is sized to
// the choice (the engine scales the picture), and only a virtual display, which exists for the stream, is remade.

import type { Screen, ViewDisplay } from "@remote/shared/displays";

export type Orientation = 0 | 1;

/** The two orientations available in the viewer. */
export const orientations: { value: Orientation; label: string }[] = [
  { value: 0, label: "Landscape" },
  { value: 1, label: "Portrait" },
];

/** What a virtual display can be made at: the driver's own bounds, the same on the host (VirtualDisplay::kModeMin, kModeMax). */
export const MODE_MIN = 480;
export const MODE_MAX = 4096;
/** A new refresh rate for a virtual display, up to the stream's top frame rate (layout.rs HZ_MIN, HZ_MAX on the host). */
export const HZ_MIN = 24;
export const HZ_MAX = 240;

/**
 * The display's current orientation. A display reported upright by its mode (taller than wide) is portrait even when
 * Windows reports no turn, as a panel that is portrait by nature does.
 */
export function orientationOf(d: Pick<ViewDisplay, "width" | "height" | "rotation">): Orientation {
  if (d.rotation !== 0) return d.rotation % 2 === 1 ? 1 : 0;
  return d.height > d.width ? 1 : 0;
}

export const isUpright = (o: Orientation) => o % 2 === 1;

/** A size as the sizes on offer name it, turned to suit the orientation: the long side is the height when upright. */
export function sizeFor(width: number, height: number, orientation: Orientation) {
  const long = Math.max(width, height), short = Math.min(width, height);
  return isUpright(orientation) ? { width: short, height: long } : { width: long, height: short };
}

/** "2560x1440" as numbers, or nothing when it is not a size. */
export function parseSize(text: string) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(text);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : undefined;
}

const bare = ({ stream: _stream, ...screen }: Screen): Screen => screen;

/** The screen as the host takes it for a change: the same display turned to `orientation`, its mode turned with it. */
export function turnedScreen(screen: Screen, orientation: Orientation): Screen {
  const swap = isUpright(orientation) !== (screen.rotation % 2 === 1);
  return bare({ ...screen, rotation: orientation, width: swap ? screen.height : screen.width, height: swap ? screen.width : screen.height });
}

/** The screen at a new size, keeping the way it is turned. */
export function sizedScreen(screen: Screen, width: number, height: number): Screen {
  return bare({ ...screen, ...sizeFor(width, height, orientationOf(screen)) });
}

/**
 * Why each orientation is off for this display, or "" when it can be chosen. `editReason` says why this viewer may not
 * change a virtual display at all (empty when they may). The current orientation is always offered.
 */
export function orientationReasons(display: Pick<ViewDisplay, "virtual" | "width" | "height" | "rotation"> | undefined, editReason: string): Record<Orientation, string> {
  const now = display ? orientationOf(display) : 0;
  const why = !display ? "No display is streaming." : !display.virtual ? "Only virtual displays can be turned." : editReason;
  return Object.fromEntries(orientations.map(o => [o.value, o.value === now ? "" : why])) as Record<Orientation, string>;
}

/** Why a size cannot be used, or "" when it can. `remake` is true when choosing it remakes a virtual display at that size. */
export function sizeReason(width: number, height: number, remake: boolean, streamMax = 4096, streamMin = 360): string {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return "Use whole pixels.";
  if (Math.max(width, height) > streamMax) return `The encoder and browsers stop at ${streamMax} pixels on a side.`;
  if (Math.min(width, height) < streamMin) return `Streams start at ${streamMin} pixels on a side.`;
  if (remake && Math.min(width, height) < MODE_MIN) return `A virtual display starts at ${MODE_MIN} pixels on a side.`;
  if (remake && (width % 2 !== 0 || height % 2 !== 0)) return "A virtual display needs an even number of pixels on each side.";
  return "";
}

/** Why a new refresh rate cannot be used for a virtual display, or "" when it can. */
export function refreshReason(hz: number): string {
  if (!Number.isInteger(hz)) return "Use a whole number of hertz.";
  if (hz < HZ_MIN || hz > HZ_MAX) return `Choose ${HZ_MIN} to ${HZ_MAX} Hz.`;
  return "";
}
