// Touch on the picture, as the mouse the computer knows: a tap clicks, a drag drags, holding still right-clicks and
// two fingers scroll. Only the viewer's ordinary pointer lines are used.

const HOLD_MS = 500;
/** How far a finger may wander and still count as still. */
const SLOP = 10;
/** Finger travel for one notch of the wheel. */
const NOTCH = 40;

interface Out {
  point(x: number, y: number): void;
  send(line: string): void;
  allowed(): boolean;
  wheel(down: boolean): void;
}

type Touch = { pointerId: number; clientX: number; clientY: number };

export function touchGestures({ point, send, allowed, wheel }: Out) {
  const fingers = new Map<number, { x: number; y: number }>();
  // "wait": one finger, not yet known to be a tap, a drag or a hold. "done": nothing more until every finger is up.
  let state: "idle" | "wait" | "drag" | "scroll" | "done" = "idle";
  let start = { x: 0, y: 0 }, travel = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const click = (button: number) => { if (allowed()) { send("press " + button); send("release " + button); } };
  const centre = () => [...fingers.values()].reduce((sum, f) => sum + f.y, 0) / fingers.size;
  const forget = () => {
    clearTimeout(timer);
    fingers.clear();
    state = "idle";
  };
  return {
    down(e: Touch) {
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      clearTimeout(timer);
      if (fingers.size === 1) {
        state = "wait";
        start = { x: e.clientX, y: e.clientY };
        point(start.x, start.y);
        timer = setTimeout(() => { state = "done"; click(3); }, HOLD_MS);
      } else {
        if (state === "drag" && allowed()) send("release 1");
        state = "scroll";
        travel = centre();
      }
    },
    move(e: Touch) {
      const finger = fingers.get(e.pointerId);
      if (!finger || !allowed()) return;
      finger.x = e.clientX;
      finger.y = e.clientY;
      if (state === "wait" && Math.hypot(e.clientX - start.x, e.clientY - start.y) > SLOP) {
        clearTimeout(timer);
        state = "drag";
        send("press 1");
      }
      if (state === "drag") point(e.clientX, e.clientY);
      if (state === "scroll") {
        // The page follows the fingers: moving them up shows what is below.
        for (let y = centre(); Math.abs(y - travel) >= NOTCH; travel += Math.sign(y - travel) * NOTCH) wheel(y < travel);
      }
    },
    up(e: Touch) {
      if (!fingers.delete(e.pointerId)) return;
      clearTimeout(timer);
      if (state === "wait") click(1);
      else if (state === "drag" && allowed()) send("release 1");
      state = fingers.size ? "done" : "idle";
    },
    /** The browser took the touch away, or the picture lost focus: let go of a held button. */
    cancel() {
      if (state === "drag" && allowed()) send("release 1");
      forget();
    },
    /** Input was revoked: forget without sending. */
    forget,
  };
}
