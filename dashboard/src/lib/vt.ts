// A small VT screen for the owner's terminal page: enough of xterm's escape sequences for a Windows pseudoconsole,
// which redraws its screen with cursor moves, erases, scroll regions and colours. No DOM and no dependency, so it
// runs under the dashboard's strict style policy and in node tests (server/vt.test.ts).
//
// Never interprets anything as a command for the page: window titles, clipboard and hyperlink sequences are read
// and dropped, and the only answers it gives the shell are the cursor position and device attributes it asks for.

export type Style = {
  fg?: string; bg?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean; inverse?: boolean;
  strike?: boolean; hidden?: boolean;
};
export type Cell = { ch: string; style: Style };
/** A run of cells in one style, for rendering. */
export type Run = { text: string; style: Style };

const PLAIN: Style = Object.freeze({});
/** The 16 colours, as CSS variables the page defines per theme (--term-0 to --term-15 in app.css). */
export const PALETTE = Array.from({ length: 16 }, (_, i) => `var(--term-${i})`);
export const SCROLLBACK = 2000;

function color256(n: number) {
  if (n < 16) return PALETTE[n];
  if (n < 232) {
    const v = [0, 95, 135, 175, 215, 255];
    const i = n - 16;
    return `rgb(${v[Math.floor(i / 36)]},${v[Math.floor(i / 6) % 6]},${v[i % 6]})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

const blank = (style: Style = PLAIN): Cell => ({ ch: " ", style });
const line = (cols: number, style?: Style) => Array.from({ length: cols }, () => blank(style && style.bg ? { bg: style.bg } : PLAIN));

type Saved = { x: number; y: number; style: Style; wrap: boolean };
const fitRow = (l: Cell[], cols: number) => l.length >= cols ? l.slice(0, cols) : [...l, ...line(cols - l.length)];

export class Screen {
  cols: number;
  rows: number;
  lines: Cell[][];
  scrollback: Cell[][] = [];
  x = 0;
  y = 0;
  style: Style = PLAIN;
  cursorVisible = true;
  /** Arrow keys send ESC O x instead of ESC [ x. */
  appCursor = false;
  bracketedPaste = false;
  /** Bumped on every change, so the page knows when to draw. */
  version = 0;
  private wrapPending = false;
  private top = 0;
  private bottom: number;
  private saved?: Saved;
  private main?: { lines: Cell[][]; saved?: Saved };
  private decoder = new TextDecoder("utf-8");
  private state: "ground" | "esc" | "csi" | "csiIgnore" | "osc" | "oscEsc" | "charset" | "dcs" | "dcsEsc" = "ground";
  private params = "";
  private oscLength = 0;
  /** Answers to the shell's queries. */
  private answer: (data: string) => void;

  constructor(cols: number, rows: number, answer: (data: string) => void = () => {}) {
    this.cols = cols;
    this.rows = rows;
    this.bottom = rows - 1;
    this.lines = Array.from({ length: rows }, () => line(cols));
    this.answer = answer;
  }

  /** Bytes from the shell. A character split across two writes is joined. */
  write(bytes: Uint8Array | string) {
    const text = typeof bytes === "string" ? bytes : this.decoder.decode(bytes, { stream: true });
    for (const ch of text) this.feed(ch);
    this.version++;
  }

  resize(cols: number, rows: number) {
    if (cols === this.cols && rows === this.rows) return;
    // Rows that no longer fit go to the scrollback from the top, as a terminal shrinking does, while the cursor stays on screen.
    while (this.lines.length > rows) {
      if (this.y > 0) {
        this.pushScrollback(this.lines.shift()!);
        this.y--;
      } else this.lines.pop();
    }
    while (this.lines.length < rows) this.lines.push(line(cols));
    this.lines = this.lines.map(l => fitRow(l, cols));
    if (this.main) {
      // The main screen, kept while a full-screen program runs, takes the new size too, or writing to it after the
      // program exits would reach rows and columns that are not there. Its rows that no longer fit are its history.
      const kept = this.main.lines;
      while (kept.length > rows) this.addScrollback(kept.shift()!);
      while (kept.length < rows) kept.push(line(cols));
      this.main.lines = kept.map(l => fitRow(l, cols));
    }
    this.cols = cols;
    this.rows = rows;
    this.top = 0;
    this.bottom = rows - 1;
    this.x = Math.min(this.x, cols - 1);
    this.y = Math.min(this.y, rows - 1);
    this.wrapPending = false;
    this.version++;
  }

  /** Text of one screen row, without trailing spaces. For tests and copying. */
  text(row: number) {
    return this.lines[row].map(c => c.ch).join("").replace(/\s+$/, "");
  }

  /** A row as runs of one style each. */
  static runs(cells: Cell[]): Run[] {
    const runs: Run[] = [];
    for (const c of cells) {
      const last = runs[runs.length - 1];
      if (last && last.style === c.style) last.text += c.ch;
      else runs.push({ text: c.ch, style: c.style });
    }
    return runs;
  }

  private pushScrollback(l: Cell[]) {
    if (this.main) return; // the alternate screen keeps no history
    this.addScrollback(l);
  }

  private addScrollback(l: Cell[]) {
    this.scrollback.push(l);
    if (this.scrollback.length > SCROLLBACK) this.scrollback.splice(0, this.scrollback.length - SCROLLBACK);
  }

  private feed(ch: string) {
    switch (this.state) {
      case "ground":
        return this.ground(ch);
      case "esc":
        return this.escape(ch);
      case "csi": {
        const c = ch.charCodeAt(0);
        if (c >= 0x40 && c <= 0x7e) {
          this.state = "ground";
          return this.csi(this.params, ch);
        }
        if (c === 0x1b) { this.state = "esc"; return; }
        if (c < 0x20) return this.control(ch);
        // Parameters and intermediates. A runaway sequence is read to its end and dropped.
        if (this.params.length < 64) this.params += ch;
        else this.state = "csiIgnore";
        return;
      }
      case "csiIgnore": {
        const c = ch.charCodeAt(0);
        if ((c >= 0x40 && c <= 0x7e) || c === 0x1b) this.state = c === 0x1b ? "esc" : "ground";
        return;
      }
      case "osc":
        // Titles, clipboard, hyperlinks: read to the end and dropped.
        if (ch === "\u0007" || ++this.oscLength > 4096) this.state = "ground";
        else if (ch === "\u001b") this.state = "oscEsc";
        return;
      case "oscEsc":
        this.state = ch === "\\" ? "ground" : "osc";
        return;
      case "dcs":
        if (ch === "\u001b") this.state = "dcsEsc";
        else if (++this.oscLength > 4096) this.state = "ground";
        return;
      case "dcsEsc":
        this.state = ch === "\\" ? "ground" : "dcs";
        return;
      case "charset":
        this.state = "ground";
        return;
    }
  }

  private control(ch: string) {
    switch (ch) {
      case "\r": this.x = 0; this.wrapPending = false; break;
      case "\n": case "\u000b": case "\u000c": this.lineFeed(); break;
      case "\b": if (this.x > 0) this.x--; this.wrapPending = false; break;
      case "\t": this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8); this.wrapPending = false; break;
    }
  }

  private ground(ch: string) {
    const c = ch.codePointAt(0)!;
    if (c === 0x1b) { this.state = "esc"; return; }
    if (c < 0x20 || c === 0x7f) return this.control(ch);
    if (c >= 0x80 && c < 0xa0) return; // C1 controls are not used by the pseudoconsole
    if (this.wrapPending) {
      this.x = 0;
      this.lineFeed();
    }
    this.lines[this.y][this.x] = { ch, style: this.style };
    if (this.x === this.cols - 1) this.wrapPending = true;
    else this.x++;
  }

  private escape(ch: string) {
    this.state = "ground";
    switch (ch) {
      case "[": this.state = "csi"; this.params = ""; return;
      case "]": this.state = "osc"; this.oscLength = 0; return;
      case "P": case "X": case "^": case "_": this.state = "dcs"; this.oscLength = 0; return;
      case "(": case ")": case "*": case "+": this.state = "charset"; return;
      case "7": this.saveCursor(); return;
      case "8": this.restoreCursor(); return;
      case "D": this.lineFeed(); return;
      case "E": this.x = 0; this.lineFeed(); return;
      case "M": this.reverseIndex(); return;
      case "c": this.reset(); return;
    }
  }

  private reset() {
    this.main = undefined;
    this.lines = Array.from({ length: this.rows }, () => line(this.cols));
    this.x = this.y = 0;
    this.style = PLAIN;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.cursorVisible = true;
    this.appCursor = this.bracketedPaste = false;
    this.wrapPending = false;
  }

  private saveCursor() {
    this.saved = { x: this.x, y: this.y, style: this.style, wrap: this.wrapPending };
  }

  private restoreCursor() {
    const s = this.saved ?? { x: 0, y: 0, style: PLAIN, wrap: false };
    this.x = Math.min(s.x, this.cols - 1);
    this.y = Math.min(s.y, this.rows - 1);
    this.style = s.style;
    this.wrapPending = s.wrap;
  }

  private lineFeed() {
    this.wrapPending = false;
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.rows - 1) this.y++;
  }

  private reverseIndex() {
    this.wrapPending = false;
    if (this.y === this.top) this.scrollDown(1);
    else if (this.y > 0) this.y--;
  }

  private scrollUp(n: number) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < n; i++) {
      const [gone] = this.lines.splice(this.top, 1);
      if (this.top === 0 && this.bottom === this.rows - 1) this.pushScrollback(gone);
      this.lines.splice(this.bottom, 0, line(this.cols, this.style));
    }
  }

  private scrollDown(n: number) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < n; i++) {
      this.lines.splice(this.bottom, 1);
      this.lines.splice(this.top, 0, line(this.cols, this.style));
    }
  }

  private erase(row: number, from: number, to: number) {
    const l = this.lines[row];
    for (let i = Math.max(0, from); i < Math.min(this.cols, to); i++) l[i] = blank(this.style.bg ? { bg: this.style.bg } : PLAIN);
  }

  private csi(raw: string, final: string) {
    const prefix = /^[?>=!]/.test(raw) ? raw[0] : "";
    const body = prefix ? raw.slice(1) : raw;
    if (/[^0-9;:]/.test(body)) return; // intermediates this screen doesn't use
    const p = body.split(";").map(v => (v === "" ? NaN : Number.parseInt(v.split(":")[0], 10)));
    const n = (i: number, fallback = 1) => (Number.isFinite(p[i]) && p[i] > 0 ? Math.min(p[i], 10_000) : fallback);
    const clampX = (v: number) => Math.max(0, Math.min(this.cols - 1, v));
    const clampY = (v: number) => Math.max(0, Math.min(this.rows - 1, v));
    if (final !== "m") this.wrapPending = false;
    if (prefix === "?") {
      if (final === "h" || final === "l") this.modes(p, final === "h");
      return;
    }
    if (prefix) {
      // Secondary device attributes and the like: answered for ESC [ > c only.
      if (prefix === ">" && final === "c") this.answer("\u001b[>0;10;1c");
      return;
    }
    switch (final) {
      case "A": this.y = Math.max(this.y >= this.top ? this.top : 0, this.y - n(0)); break;
      case "B": this.y = Math.min(this.y <= this.bottom ? this.bottom : this.rows - 1, this.y + n(0)); break;
      case "C": this.x = clampX(this.x + n(0)); break;
      case "D": this.x = clampX(this.x - n(0)); break;
      case "E": this.y = clampY(this.y + n(0)); this.x = 0; break;
      case "F": this.y = clampY(this.y - n(0)); this.x = 0; break;
      case "G": case "`": this.x = clampX(n(0) - 1); break;
      case "d": this.y = clampY(n(0) - 1); break;
      case "H": case "f": this.y = clampY(n(0) - 1); this.x = clampX(n(1) - 1); break;
      case "J": {
        const mode = Number.isFinite(p[0]) ? p[0] : 0;
        if (mode === 0) { this.erase(this.y, this.x, this.cols); for (let r = this.y + 1; r < this.rows; r++) this.erase(r, 0, this.cols); }
        else if (mode === 1) { for (let r = 0; r < this.y; r++) this.erase(r, 0, this.cols); this.erase(this.y, 0, this.x + 1); }
        else if (mode === 2) for (let r = 0; r < this.rows; r++) this.erase(r, 0, this.cols);
        else if (mode === 3) this.scrollback = [];
        break;
      }
      case "K": {
        const mode = Number.isFinite(p[0]) ? p[0] : 0;
        if (mode === 0) this.erase(this.y, this.x, this.cols);
        else if (mode === 1) this.erase(this.y, 0, this.x + 1);
        else if (mode === 2) this.erase(this.y, 0, this.cols);
        break;
      }
      case "X": this.erase(this.y, this.x, this.x + n(0)); break;
      case "@": {
        const l = this.lines[this.y];
        const count = Math.min(n(0), this.cols - this.x);
        l.splice(this.x, 0, ...line(count, this.style));
        l.length = this.cols;
        break;
      }
      case "P": {
        const l = this.lines[this.y];
        const count = Math.min(n(0), this.cols - this.x);
        l.splice(this.x, count);
        l.push(...line(count, this.style));
        break;
      }
      case "L": case "M": {
        if (this.y < this.top || this.y > this.bottom) break;
        const top = this.top;
        this.top = this.y;
        if (final === "L") this.scrollDown(n(0)); else this.scrollUpInPlace(n(0));
        this.top = top;
        this.x = 0;
        break;
      }
      case "S": this.scrollUpInPlace(n(0)); break;
      case "T": this.scrollDown(n(0)); break;
      case "r": {
        const top = n(0) - 1;
        const bottom = Number.isFinite(p[1]) && p[1] > 0 ? Math.min(p[1], this.rows) - 1 : this.rows - 1;
        if (top < bottom) {
          this.top = top;
          this.bottom = bottom;
          this.x = 0;
          this.y = 0;
        }
        break;
      }
      case "s": this.saveCursor(); break;
      case "u": this.restoreCursor(); break;
      case "m": this.sgr(p); break;
      case "n":
        if (p[0] === 5) this.answer("\u001b[0n");
        else if (p[0] === 6) this.answer(`\u001b[${this.y + 1};${this.x + 1}R`);
        break;
      case "c": if (!p[0]) this.answer("\u001b[?1;0c"); break;
    }
  }

  /** Scrolls the region up without keeping lines in the scrollback (CSI S and delete lines). */
  private scrollUpInPlace(n: number) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < n; i++) {
      this.lines.splice(this.top, 1);
      this.lines.splice(this.bottom, 0, line(this.cols, this.style));
    }
  }

  private modes(p: number[], on: boolean) {
    for (const mode of p) {
      if (mode === 25) this.cursorVisible = on;
      else if (mode === 1) this.appCursor = on;
      else if (mode === 2004) this.bracketedPaste = on;
      else if (mode === 1049 || mode === 1047 || mode === 47) {
        if (on && !this.main) {
          if (mode === 1049) this.saveCursor();
          this.main = { lines: this.lines, saved: this.saved };
          this.lines = Array.from({ length: this.rows }, () => line(this.cols));
        } else if (!on && this.main) {
          this.lines = this.main.lines;
          this.saved = this.main.saved;
          this.main = undefined;
          if (mode === 1049) this.restoreCursor();
        }
      }
    }
  }

  private sgr(p: number[]) {
    if (!p.length) p = [0];
    let s: Style = { ...this.style };
    for (let i = 0; i < p.length; i++) {
      const v = Number.isFinite(p[i]) ? p[i] : 0;
      if (v === 0) s = {};
      else if (v === 1) s.bold = true;
      else if (v === 2) s.dim = true;
      else if (v === 3) s.italic = true;
      else if (v === 4) s.underline = true;
      else if (v === 7) s.inverse = true;
      else if (v === 8) s.hidden = true;
      else if (v === 9) s.strike = true;
      else if (v === 22) s.bold = s.dim = false;
      else if (v === 23) s.italic = false;
      else if (v === 24) s.underline = false;
      else if (v === 27) s.inverse = false;
      else if (v === 28) s.hidden = false;
      else if (v === 29) s.strike = false;
      else if (v >= 30 && v <= 37) s.fg = PALETTE[v - 30];
      else if (v === 39) delete s.fg;
      else if (v >= 40 && v <= 47) s.bg = PALETTE[v - 40];
      else if (v === 49) delete s.bg;
      else if (v >= 90 && v <= 97) s.fg = PALETTE[v - 90 + 8];
      else if (v >= 100 && v <= 107) s.bg = PALETTE[v - 100 + 8];
      else if (v === 38 || v === 48) {
        let color: string | undefined;
        if (p[i + 1] === 5 && Number.isFinite(p[i + 2])) {
          color = color256(Math.max(0, Math.min(255, p[i + 2])));
          i += 2;
        } else if (p[i + 1] === 2 && [2, 3, 4].every(k => Number.isFinite(p[i + k]))) {
          const [r, g, b] = [p[i + 2], p[i + 3], p[i + 4]].map(c => Math.max(0, Math.min(255, c)));
          color = `rgb(${r},${g},${b})`;
          i += 4;
        } else break;
        if (v === 38) s.fg = color; else s.bg = color;
      }
    }
    // Cells share style objects, so runs compare by reference.
    this.style = Object.keys(s).some(k => s[k as keyof Style] !== undefined && s[k as keyof Style] !== false) ? Object.freeze(s) : PLAIN;
  }
}

type Key = { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean };

/**
 * The key that moves focus out of the terminal: Tab and Shift+Tab go to the shell (completion), so keyboard users
 * need another way out. Ctrl+Shift+F6 sends nothing to the shell. The page says so under the terminal.
 */
export const LEAVE_KEY = "Ctrl+Shift+F6";
export const leavesTerminal = (e: Key) => e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.key === "F6";

/** What a key sends to the shell, or undefined to leave it to the browser (typing, paste, copy, leaving). */
export function keyInput(e: Key, appCursor: boolean): string | undefined {
  if (e.metaKey || leavesTerminal(e)) return;
  const arrows: Record<string, string> = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F" };
  const tilde: Record<string, number> = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 };
  const mod = 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
  if (e.key in arrows) {
    const k = arrows[e.key];
    if (mod > 1) return `\u001b[1;${mod}${k}`;
    return (appCursor ? "\u001bO" : "\u001b[") + k;
  }
  if (e.key in tilde) return `\u001b[${tilde[e.key]}${mod > 1 ? ";" + mod : ""}~`;
  const f = /^F([1-4])$/.exec(e.key);
  if (f) return mod > 1 ? `\u001b[1;${mod}${"PQRS"[+f[1] - 1]}` : `\u001bO${"PQRS"[+f[1] - 1]}`;
  switch (e.key) {
    case "Enter": return e.altKey ? "\u001b\r" : "\r";
    case "Backspace": return e.ctrlKey ? "\u0008" : e.altKey ? "\u001b\u007f" : "\u007f";
    case "Tab": return e.shiftKey ? "\u001b[Z" : e.ctrlKey ? undefined : "\t";
    case "Escape": return "\u001b";
  }
  if (e.ctrlKey && !e.altKey && e.key.length === 1) {
    // Ctrl+Shift+C and Ctrl+Shift+V copy and paste in the browser; plain Ctrl+V pastes the browser's clipboard too.
    const lower = e.key.toLowerCase();
    if (e.shiftKey && (lower === "c" || lower === "v")) return;
    if (!e.shiftKey && lower === "v") return;
    if (lower >= "a" && lower <= "z") return String.fromCharCode(lower.charCodeAt(0) - 96);
    const special: Record<string, string> = { "@": "\u0000", " ": "\u0000", "[": "\u001b", "\\": "\u001c", "]": "\u001d", "^": "\u001e", "_": "\u001f", "/": "\u001f" };
    if (e.key in special && special[e.key] !== "\u0000") return special[e.key];
    return;
  }
  if (e.altKey && !e.ctrlKey && e.key.length === 1) return "\u001b" + e.key;
}

/** Splits text into pieces of at most `max` UTF-8 bytes, never inside a character, without NULs. */
export function chunks(text: string, max: number) {
  const out: string[] = [];
  let piece = "";
  let bytes = 0;
  for (const ch of text.replace(/\u0000/g, "")) {
    const c = ch.codePointAt(0)!;
    const size = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (bytes + size > max) {
      out.push(piece);
      piece = "";
      bytes = 0;
    }
    piece += ch;
    bytes += size;
  }
  if (piece) out.push(piece);
  return out;
}
