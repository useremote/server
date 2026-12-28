// What a check really did, line by line, for View log. A check that runs inside `recorded` gets every `step` and `note`
// made meanwhile, also after an await and beside other checks. Outside one they record nothing.
//
// Never note what a request or a file contains, or a one-time code. Only a command's short answer is shown (`answer`),
// and everything passes `finish`, which takes names, addresses and secrets out.
import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage<string[]>();
export const recorded = <T>(lines: string[], run: () => T): T => current.run(lines, run);

/** One line. Two spaces in front mean an answer to the line above. */
export const note = (line: string) => void current.getStore()?.push(line);

/** Why something failed, in a few words: the system's code, or else the message. */
function why(e: unknown): string {
  const { code, errno, cause, message } = e as NodeJS.ErrnoException & { cause?: { code?: unknown } };
  const known = typeof cause?.code === "string" ? cause.code : errno !== undefined && code ? code : "";
  return known === "ENOENT" ? "not there" : known || message;
}

/** Does one thing and notes what it was, what came back and, from 1 ms, how long it took. */
export function step<T>(did: string, act: () => T, say: (result: Awaited<T>) => string): T {
  const lines = current.getStore();
  if (!lines) return act();
  const at = lines.push(did) - 1, started = performance.now();
  const end = (got: string) => {
    const ms = Math.round(performance.now() - started);
    const all = got + (ms ? `, ${ms} ms` : "");
    if (did.startsWith("$ ")) lines.splice(at + 1, 0, ...all.split("\n").map((l) => `  ${l}`));
    else lines[at] = `${did}: ${all}`;
  };
  const failed = (e: unknown): never => {
    end(why(e));
    throw e;
  };
  try {
    const result = act();
    if (result instanceof Promise) return result.then((r) => (end(say(r)), r), failed) as T;
    end(say(result as Awaited<T>));
    return result;
  } catch (e) {
    return failed(e);
  }
}

/** A command as it could be typed. */
export const typed = (cmd: string, args: string[]) => ["$", cmd, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(" ");

/** A command's answer: a short one whole, a long one only counted. */
export function answer(r: { code: number; stdout: string }): string {
  const out = r.stdout.trim().replaceAll("\r", ""), count = out ? out.split("\n").length : 0;
  const shown = count <= 3 && out.length <= 600 ? out : `${count} ${count === 1 ? "line" : "lines"}`;
  return `${count ? `${shown}\n` : ""}Exit code ${r.code}`;
}

const LINE = 1200, LINES = 40;

/** The finished log. Private parts go before anything is cut: half a secret no longer looks like one. */
export function finish(lines: string[], scrub: (text: string) => string): string[] {
  const all = scrub(lines.join("\n")).split("\n").map((l) => (l.length > LINE ? `${l.slice(0, LINE)} (${l.length - LINE} more characters)` : l));
  // The last line is the result.
  return all.length > LINES ? [...all.slice(0, LINES - 2), `(${all.length - LINES + 1} more lines)`, all.at(-1)!] : all;
}
