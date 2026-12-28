import { useMemo, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { KeyboardIcon } from "@phosphor-icons/react";
import { screenInput } from "../lib/stream";
import { keyLines, tap, typeable } from "../lib/touch-keyboard";
import { toasts } from "../lib/store";

/** Never empty, so Backspace always has something to delete and the phone reports it. */
const PAD = "  ";

/** A button that brings up the phone's own keyboard and types what it produces on the computer: into the permission
 * prompt or lock screen `screen` while one takes the keyboard. */
export function TouchKeyboard({ deviceId, sessionId, screen }: { deviceId: string; sessionId?: string; screen?: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // Another session has another stream behind the same device.
  const send = useMemo(() => screenInput(deviceId, screen), [deviceId, sessionId, screen]);
  /** Where a word that is still being composed goes: to the screen it was begun for. */
  const composing = useRef<typeof send>(undefined);
  const warned = useRef(false);
  const [open, setOpen] = useState(false);

  const reset = () => {
    const el = field.current;
    if (!el) return;
    el.value = PAD;
    el.setSelectionRange(PAD.length, PAD.length);
  };
  const read = () => {
    if (composing.current) return;
    const value = field.current?.value ?? PAD;
    const added = value.slice(PAD.length);
    if ([...added].some(character => !typeable(character)) && !warned.current) {
      warned.current = true;
      toasts.add({ title: "Some characters can't be typed from here", timeout: 5000 });
    }
    send(keyLines(PAD, value));
    reset();
  };

  return (
    <>
      <Button ref={trigger} variant="ghost" shape="square" aria-label={open ? "Hide keyboard" : "Show keyboard"} aria-pressed={open}
        className={open ? "bg-kumo-tint" : undefined} icon={<KeyboardIcon />}
        // Keeps the field focused, so the second tap closes the keyboard instead of reopening it.
        onPointerDown={e => e.preventDefault()}
        onClick={() => {
          // Focus has to happen inside the tap, or a phone does not raise its keyboard.
          if (open) trigger.current?.focus();
          else {
            reset();
            field.current?.focus();
          }
        }} />
      <textarea ref={field} aria-label="Type on the computer" data-touch-keyboard rows={1} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        // Off screen, not hidden: a hidden field takes no keyboard. 16px keeps iOS from zooming to it.
        className="pointer-events-none fixed top-0 left-0 size-px text-[16px] opacity-0" tabIndex={-1}
        onFocus={() => { setOpen(true); reset(); }}
        onBlur={() => { composing.current = undefined; setOpen(false); }}
        onInput={read}
        onCompositionStart={() => { composing.current = send; }}
        onCompositionEnd={() => {
          const begun = composing.current;
          composing.current = undefined;
          if (begun === send) read();
          else reset();
        }}
        onKeyDown={e => {
          if (e.key === "Escape" && !composing.current) {
            e.preventDefault();
            e.stopPropagation();
            trigger.current?.focus();
            return;
          }
          if (composing.current) return;
          // Text arrives through the input event.
          const vk = ({ ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 } as Record<string, number>)[e.key];
          if (vk) { e.preventDefault(); send(tap(vk)); }
        }} />
    </>
  );
}
