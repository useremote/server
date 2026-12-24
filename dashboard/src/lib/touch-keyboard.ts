// The on-screen keyboard of a phone, turned into the key lines the engine accepts. There is no text line in the
// protocol, so each character is the key that types it on a US keyboard; anything else is left out.

const SHIFT = 16;
/** Characters on their own key, plain and with Shift, by Windows virtual key. */
const paired: [vk: number, plain: string, shifted: string][] = [
  [186, ";", ":"], [187, "=", "+"], [188, ",", "<"], [189, "-", "_"], [190, ".", ">"], [191, "/", "?"],
  [192, "`", "~"], [219, "[", "{"], [220, "\\", "|"], [221, "]", "}"], [222, "'", "\""],
  ...[...")!@#$%^&*("].map((shifted, digit): [number, string, string] => [48 + digit, String(digit), shifted]),
];
const table = new Map<string, [vk: number, shift: boolean]>([[" ", [32, false]], ["\n", [13, false]], ["\t", [9, false]]]);
for (const [vk, plain, shifted] of paired) table.set(plain, [vk, false]).set(shifted, [vk, true]);
for (let vk = 65; vk <= 90; vk++) table.set(String.fromCharCode(vk + 32), [vk, false]).set(String.fromCharCode(vk), [vk, true]);

/** Curly quotes and dashes that phone keyboards put in by themselves, as the keys a person meant. */
const plainer = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, "\"").replace(/[–—]/g, "-").replace(/ /g, " ");

export const typeable = (text: string) => [...plainer(text)].filter(c => table.has(c)).join("");

export const tap = (vk: number) => ["down " + vk, "up " + vk];

/**
 * The lines that turn `before` into `after` on the computer: Backspace over what went, then the new characters. This
 * follows autocorrect and composed input, which replace text as well as add it.
 */
export function keyLines(before: string, after: string): string[] {
  const was = typeable(before), is = typeable(after);
  let same = 0;
  while (same < was.length && was[same] === is[same]) same++;
  const lines: string[] = [];
  for (let i = same; i < was.length; i++) lines.push(...tap(8));
  for (const c of is.slice(same)) {
    const [vk, shift] = table.get(c)!;
    if (shift) lines.push("down " + SHIFT, ...tap(vk), "up " + SHIFT);
    else lines.push(...tap(vk));
  }
  return lines;
}
