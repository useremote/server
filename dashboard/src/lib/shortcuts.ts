// Remote-desktop shortcuts: key combinations sent to the computer being controlled.
// Pure helpers only, so the stream client, the reference and the tests agree.

export interface Combo {
  id: string;
  label: string;
  /** Windows virtual-key codes, pressed in order and released in reverse. Absent for Ctrl+Alt+Del, which has its own message. */
  codes?: readonly number[];
  /** Shown beside the choice when it needs care. */
  warning?: string;
}

/** What the viewer protocol can send. Every entry here works; the host takes any key code from 8 to 254. */
export const combos: readonly Combo[] = [
  { id: "Alt+Tab", label: "Switch apps", codes: [18, 9] },
  { id: "Alt+Shift+Tab", label: "Switch apps backwards", codes: [18, 16, 9] },
  { id: "Alt+F4", label: "Close the active window", codes: [18, 115], warning: "Closes the window in front on the computer." },
  { id: "Win", label: "Start menu", codes: [91] },
  { id: "Win+D", label: "Show the desktop", codes: [91, 68] },
  { id: "Win+E", label: "File Explorer", codes: [91, 69] },
  { id: "Win+R", label: "Run", codes: [91, 82] },
  { id: "Win+Shift+S", label: "Screen snip", codes: [91, 16, 83] },
  { id: "PrtSc", label: "Screenshot", codes: [44] },
  { id: "Ctrl+Esc", label: "Start menu (Ctrl+Esc)", codes: [17, 27] },
  { id: "Ctrl+Shift+Esc", label: "Task manager", codes: [17, 16, 27] },
  { id: "Ctrl+Alt+Del", label: "Security screen", warning: "Needs Control with elevated keys." },
  { id: "Win+L", label: "Lock screen", codes: [91, 76], warning: "Locks the computer. Sign in on it again to continue." },
];

export const comboById = (id: string) => combos.find(c => c.id === id);

/** The key codes of a combo in the order they go down, or "attention" for Ctrl+Alt+Del. */
export function comboKeys(id: string): readonly number[] | "attention" | undefined {
  if (id === "Ctrl+Alt+Del") return "attention";
  return comboById(id)?.codes;
}

/** The lines the viewer sends for a combo: presses in order, then releases in reverse. */
export function comboLines(id: string): string[] | undefined {
  const keys = comboKeys(id);
  if (keys === "attention") return ["attention"];
  if (!keys) return undefined;
  return [...keys.map(code => "down " + code), ...[...keys].reverse().map(code => "up " + code)];
}

export interface BuiltIn {
  keys: string;
  does: string;
  where: string;
}

/** The shortcuts the session page has of its own. */
export const builtInShortcuts: readonly BuiltIn[] = [
  { keys: "?", does: "Open this reference", where: "Outside the picture" },
  { keys: "Ctrl+K", does: "Open the command palette", where: "Anywhere" },
  { keys: "Ctrl+Shift+Alt+X", does: "Exit full screen. The computer does not receive the X", where: "Full screen" },
  { keys: "Esc", does: "Hold for 1 second to show the toolbar and free the mouse. A single press goes to the computer and does not leave full screen when the browser allows holding the key", where: "Full screen" },
  { keys: "Click the picture", does: "Hide the toolbar", where: "Full screen" },
];
