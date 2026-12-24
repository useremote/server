export type Screen = {
  id: number; virtualized: boolean; x: number; y: number;
  width: number; height: number; hz: number; rotation: number; stream?: number | null;
};

/**
 * A display as every viewer may see it, whatever their role: its kind, size and place on the host.
 * Built from the host's monitor list and, when the host reports it, its display geometry.
 */
export type ViewDisplay = {
  id: string; label: string; virtual: boolean; primary?: boolean;
  x: number; y: number; width: number; height: number; rotation: number;
};

export const FALLBACK_SIZE = { width: 1920, height: 1080 };

/** The monitors the engine can stream, each with the geometry of the screen that carries it (`stream` is its index). */
export function viewDisplays(monitors: { id: number; name: string; primary?: boolean }[], screens: Screen[] | undefined): ViewDisplay[] {
  let spare = 0;
  return monitors.map(m => {
    const s = screens?.find(r => r.stream === m.id);
    // A host that reports no geometry: tiles side by side in list order.
    const x = s ? s.x : spare;
    if (!s) spare += FALLBACK_SIZE.width;
    return { id: String(m.id), label: m.name, virtual: s?.virtualized === true, primary: m.primary === true ? true : undefined,
      x, y: s ? s.y : 0, width: s?.width ?? FALLBACK_SIZE.width, height: s?.height ?? FALLBACK_SIZE.height, rotation: s?.rotation ?? 0 };
  });
}
