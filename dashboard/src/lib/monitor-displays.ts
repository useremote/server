import type { ViewDisplay } from "@remote/shared/displays";
import { FALLBACK_SIZE } from "@remote/shared/displays";

/** Physical monitors and virtual displays, each in the host's order. */
export function groupDisplays(displays: ViewDisplay[]) {
  return { physical: displays.filter(d => !d.virtual), virtual: displays.filter(d => d.virtual) };
}

type Loose = { id: string; label?: string; virtual?: boolean; primary?: boolean; x?: number; y?: number; width?: number; height?: number; rotation?: number };

/**
 * What the device reports as its displays, made whole: a host or dashboard that sends no geometry gets 1920 by 1080
 * tiles side by side, and a virtual display is named by its place in the list, as the picker has always named it.
 */
export function toViewDisplays(list: Loose[] | undefined): ViewDisplay[] {
  let spare = 0;
  return (list ?? []).map(d => {
    const hasPlace = typeof d.x === "number" && typeof d.y === "number";
    const x = hasPlace ? d.x! : spare;
    if (!hasPlace) spare += FALLBACK_SIZE.width;
    const virtual = d.virtual === true;
    return { id: d.id, virtual, primary: d.primary, x, y: hasPlace ? d.y! : 0,
      width: d.width && d.width > 0 ? d.width : FALLBACK_SIZE.width, height: d.height && d.height > 0 ? d.height : FALLBACK_SIZE.height,
      rotation: d.rotation ?? 0, label: virtual ? `Virtual display ${Number(d.id) + 1}` : d.label || `Display ${Number(d.id) + 1}` };
  });
}
