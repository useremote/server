// The lock screen of a computer in an Administrative session. The helper on the computer sends its pictures and takes what is
// typed (docs/uac.md in useremote/connect). Pictures and typing are kept nowhere here either.
import { useEffect, useRef, useState } from "react";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Text } from "@cloudflare/kumo/components/text";
import type { LockScreen } from "../lib/types";
import { usePromptInput } from "./permission-prompts";

/** How soon a picture that didn't arrive is asked for again, when no newer one comes first. */
const RETRY_MS = 1000;

/** Draws the newest picture onto a canvas, one at a time: a slow connection skips pictures instead of falling behind. */
function useNewestPicture(deviceId: string, { id, version }: LockScreen) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const newest = useRef(version);
  const next = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    let over = false, loading = false, drawn = 0, retry: ReturnType<typeof setTimeout> | undefined;
    next.current = () => {
      if (over || loading || drawn === newest.current) return;
      clearTimeout(retry);
      loading = true;
      const asked = newest.current, picture = new Image();
      picture.onload = () => {
        loading = false;
        const el = canvas.current;
        if (over || !el) return;
        const { naturalWidth: width, naturalHeight: height } = picture;
        if (el.width !== width || el.height !== height) {
          [el.width, el.height] = [width, height];
          setSize({ width, height });
        }
        el.getContext("2d")?.drawImage(picture, 0, 0);
        drawn = asked;
        next.current?.();
      };
      picture.onerror = () => {
        loading = false;
        if (over) return;
        if (newest.current !== asked) next.current?.();
        else retry = setTimeout(() => next.current?.(), RETRY_MS);
      };
      picture.src = `/api/devices/${encodeURIComponent(deviceId)}/lock-screen/${id}?v=${asked}`;
    };
    next.current();
    return () => {
      over = true;
      clearTimeout(retry);
    };
  }, [deviceId, id]);
  useEffect(() => {
    newest.current = version;
    next.current?.();
  }, [version]);
  return { canvas, size };
}

/** The lock screen in place of the picture. It takes the mouse and keyboard until the computer is unlocked. */
export function LockScreenView({ deviceId, lock }: { deviceId: string; lock: LockScreen }) {
  const screen = usePromptInput(deviceId, lock.id);
  const { canvas, size } = useNewestPicture(deviceId, lock);
  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-black" onClick={e => e.stopPropagation()}>
      <div className="flex flex-wrap items-baseline gap-x-2 border-b border-kumo-line bg-kumo-base px-4 py-2" role="status">
        <Text as="span" bold>This computer is locked</Text>
        <Text as="span" variant="secondary">Sign in here as you would at the computer.</Text>
      </div>
      <div className="relative grid min-h-0 flex-1 place-items-center [container-type:size]">
        {!size && (
          <div className="absolute inset-0 grid place-items-center" role="status">
            <div className="grid justify-items-center gap-3 text-base text-white">
              <Loader size="lg" aria-label="Getting the lock screen" />
              <p className="m-0">Getting the lock screen</p>
            </div>
          </div>
        )}
        <div ref={screen} tabIndex={0} role="application" aria-label="Lock screen. Keys you press go to the computer."
          className="touch-none -outline-offset-2 focus-visible:outline-2 focus-visible:outline-kumo-brand"
          style={size ? { width: `min(100cqw, ${100 * size.width / size.height}cqh)`, aspectRatio: `${size.width} / ${size.height}` } : { width: "100%", height: "100%" }}>
          <canvas ref={canvas} className="block size-full select-none" hidden={!size} />
        </div>
      </div>
    </div>
  );
}
