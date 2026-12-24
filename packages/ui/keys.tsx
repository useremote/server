// A keyboard shortcut as chips: one per key, joined with "+". The chips are <kbd> elements, so they are not buttons,
// take no focus and do nothing when clicked. Used wherever a shortcut is shown (styles in theme.css).
import type { ReactNode } from "react";

/** One key. */
export function Key({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

/** A combination such as "Ctrl+Shift+F6", or a list of keys that are alternatives or a sequence, shown without "+". */
export function Keys({ keys, className }: { keys: string | readonly string[]; className?: string }) {
  const parts = typeof keys === "string" ? keys.split("+").filter(Boolean) : keys;
  const joined = typeof keys === "string";
  return (
    <span className={"kbd-group" + (className ? " " + className : "")} aria-label={joined ? keys : parts.join(" ")}>
      {parts.map((part, i) => (
        <span key={i} className="kbd-part" aria-hidden>
          {i > 0 && joined && <span className="kbd-plus">+</span>}
          <Key>{part}</Key>
        </span>
      ))}
    </span>
  );
}
