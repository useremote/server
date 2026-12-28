// The terminal on a paired computer (server/terminal.ts, Remote Connect's src/terminal.rs).
import { memo, useCallback, useEffect, useRef, useState, type ClipboardEvent, type CompositionEvent, type FormEvent, type KeyboardEvent } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Keys } from "@remote/ui/keys";
import {
  Bucket, INPUT_BURST_BYTES, INPUT_BYTES_PER_SECOND, INPUT_MAX_BYTES, MAX_COLS, MAX_ROWS, MIN_COLS, MIN_ROWS, PASTE_MAX_BYTES, utf8Bytes,
} from "@remote/shared/terminal";
import { call, checkAllowed, ReverificationRequired } from "../lib/remote-backend";
import { ConfirmIdentity, type Methods } from "../components/confirm-identity";
import { navigate } from "../lib/router";
import { toasts, useStore } from "../lib/store";
import { isAdmin } from "../lib/access";
import { chunks, keyInput, LEAVE_KEY, leavesTerminal, Screen, type Cell, type Style } from "../lib/vt";
import { DismissibleBanner, LocalTimestamp, SectionHeading } from "../components/common";
import { DeviceHeader } from "./device";
import { AppShell } from "../components/shell";

type Active = { id: string; device: string; user: string; client: string; since: string; state: "open" | "opening"; idleEndsAt: string; endsAt: string };
type Availability = { available: boolean; reason?: string; active?: Active };
type Phase = "checking" | "idle" | "opening" | "open" | "ended";

// Colours are CSS variables (--term-* in app.css), so the screen follows Kumo's light and dark themes.
const FG = "var(--term-fg)";
const BG = "var(--term-bg)";

function css(style: Style): Record<string, string> | undefined {
  if (style.fg === undefined && style.bg === undefined && !style.inverse) return;
  const fg = style.fg ?? FG;
  const bg = style.bg ?? BG;
  return style.inverse ? { color: bg, backgroundColor: fg } : { color: fg, ...(style.bg ? { backgroundColor: bg } : {}) };
}

const classes = (s: Style) =>
  [s.bold && "font-semibold", s.dim && "opacity-60", s.italic && "italic", s.underline && "underline", s.strike && "line-through", s.hidden && "invisible"]
    .filter(Boolean).join(" ") || undefined;

/** One row. Scrollback rows never change, so they are drawn once. Styles are set through the DOM, as the page's policy needs. */
const Line = memo(function Line({ cells }: { cells: Cell[]; version?: number }) {
  return (
    <div className="h-[1lh] whitespace-pre">
      {Screen.runs(cells).map((run, i) => <span key={i} className={classes(run.style)} style={css(run.style)}>{run.text}</span>)}
    </div>
  );
}, (a, b) => a.cells === b.cells && a.version === b.version);

/** Moves focus to what follows the terminal's input on the page, as Tab would anywhere else. */
function leave(from: HTMLElement) {
  const all = [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")]
    .filter(el => el === from || (el.tabIndex >= 0 && el.getClientRects().length > 0));
  const at = all.indexOf(from);
  (all[at + 1] ?? all.find(el => el !== from))?.focus();
}

export function TerminalPage({ id }: { id: string }) {
  const device = useStore(s => s.devices.find(d => d.id === id));
  const admin = useStore(s => isAdmin(s.me));
  // Admins always have it; a User only if their account includes it (the server says so on the device).
  const owner = admin || device?.terminal === true;
  const crumbs = [{ label: "Devices", href: "/devices" }, { label: device?.name ?? "Device", href: `/devices/${id}` }, { label: "Terminal" }];
  if (!device)
    return (
      <AppShell crumbs={crumbs}>
        <Empty title="This device isn't on the server" contents={<Button onClick={() => navigate("/devices")}>Back to devices</Button>} />
      </AppShell>
    );
  if (!owner)
    return (
      <AppShell crumbs={crumbs}>
        <Empty title="Your account doesn't include the terminal" contents={<Button onClick={() => navigate(`/devices/${id}`)}>Back to device</Button>} />
      </AppShell>
    );
  return (
    <AppShell crumbs={crumbs}>
      <DeviceHeader device={device} tab="terminal" />
      <TerminalView id={id} name={device.name} />
    </AppShell>
  );
}

function TerminalView({ id, name }: { id: string; name: string }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [info, setInfo] = useState<Availability>();
  const [methods, setMethods] = useState<Methods>();
  const [problem, setProblem] = useState("");
  const [ended, setEnded] = useState("");
  const [, draw] = useState(0);
  const [focused, setFocused] = useState(false);
  const socket = useRef<WebSocket | null>(null);
  const screen = useRef<Screen | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const cell = useRef({ width: 8, height: 18 });
  const bucket = useRef(new Bucket(INPUT_BYTES_PER_SECOND, INPUT_BURST_BYTES));
  const frame = useRef(0);
  /** Bumped by each open and by ending or leaving, so an open still waiting on the network stops when it resumes. */
  const attempt = useRef(0);
  const endedHere = useRef(false);
  /** Whether the computer confirmed the terminal, and the size it has: resizes before that are applied on confirmation. */
  const hostOpen = useRef(false);
  const hostSize = useRef({ cols: 0, rows: 0 });

  const refresh = useCallback(async () => {
    try {
      const next = await call<Availability>("GET", `/api/devices/${id}/terminal`);
      setInfo(next);
      setProblem("");
      return next;
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Couldn't check this device.");
    }
  }, [id]);

  useEffect(() => {
    void refresh().then(() => setPhase(p => (p === "checking" ? "idle" : p)));
  }, [refresh]);

  // While no terminal runs here, keep what the computer allows current.
  useEffect(() => {
    if (phase !== "idle" && phase !== "ended") return;
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [phase, refresh]);

  // The input field is enabled once the terminal opens, and only then takes focus.
  useEffect(() => {
    if (phase === "open") input.current?.focus();
  }, [phase]);

  // Leaving the page ends the terminal, and stops one still opening.
  useEffect(() => () => {
    attempt.current++;
    socket.current?.close(1000, "Left the page");
  }, []);

  const schedule = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = scroller.current;
      const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < cell.current.height * 2;
      draw(n => n + 1);
      if (atBottom) requestAnimationFrame(() => el && (el.scrollTop = el.scrollHeight));
    });
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  /** The size that fits the terminal area, within the limits the server and computer accept. */
  const measure = () => {
    const p = probe.current;
    if (p) {
      const r = p.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) cell.current = { width: r.width / 10, height: r.height };
    }
    const el = area.current;
    const width = el ? el.clientWidth - 16 : 800;
    const height = el ? el.clientHeight - 16 : 400;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    return { cols: clamp(Math.floor(width / cell.current.width), MIN_COLS, MAX_COLS), rows: clamp(Math.floor(height / cell.current.height), MIN_ROWS, MAX_ROWS) };
  };

  const sendRaw = (msg: object) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  /** Fits the screen to the page, and tells the computer once it has confirmed the terminal. */
  const fit = () => {
    const s = screen.current;
    if (!s || !socket.current) return;
    const size = measure();
    if (size.cols !== s.cols || size.rows !== s.rows) {
      s.resize(size.cols, size.rows);
      schedule();
    }
    if (hostOpen.current && (size.cols !== hostSize.current.cols || size.rows !== hostSize.current.rows)) {
      hostSize.current = size;
      sendRaw({ t: "resize", ...size });
    }
  };

  /**
   * Sends input in pieces the server accepts, refusing what would go past the input limit and end the terminal.
   * `auto` marks the screen's own answers to the shell's queries, which don't count as activity.
   */
  const send = (data: string, paste = false, auto = false) => {
    if (!data || socket.current?.readyState !== WebSocket.OPEN) return;
    const bytes = utf8Bytes(data);
    if (paste && bytes > PASTE_MAX_BYTES) {
      toasts.add({ title: "Paste is too long", description: `Paste at most ${PASTE_MAX_BYTES / 1024} KB at a time.`, variant: "error", timeout: 6000 });
      return;
    }
    if (!bucket.current.take(bytes)) {
      toasts.add({ title: "Too much input at once", description: "Wait a moment and try again.", variant: "error", timeout: 6000 });
      return;
    }
    for (const piece of chunks(data, INPUT_MAX_BYTES)) sendRaw(auto ? { t: "input", data: piece, auto: true } : { t: "input", data: piece });
  };

  const open = async () => {
    if (!area.current) return;
    const mine = ++attempt.current;
    const current = () => attempt.current === mine;
    setEnded("");
    setPhase("opening");
    // The last terminal's screen goes, so nothing from it is mistaken for the new one.
    screen.current = null;
    let ticket: string;
    // Ask first: a terminal that is no longer allowed says so at once. The server checks again on the ticket, the socket and every message.
    if (!(await checkAllowed(id, "terminal"))) {
      if (!current()) return;
      setEnded("Your account can't open a terminal on this device any more.");
      setPhase("ended");
      void refresh();
      return;
    }
    try {
      ({ ticket } = await call<{ ticket: string }>("POST", `/api/devices/${id}/terminal`));
    } catch (e) {
      if (!current()) return;
      if (e instanceof ReverificationRequired) {
        try {
          const found = await call<Methods>("GET", "/api/auth/settings");
          if (!current()) return;
          setMethods(found);
          setPhase("idle");
          return;
        } catch (failure) {
          if (!current()) return;
          e = failure;
        }
      }
      setEnded(e instanceof Error ? e.message : "Couldn't open the terminal.");
      setPhase("ended");
      void refresh();
      return;
    }
    // Ended, or the page left, while the ticket was on its way: nothing more happens.
    if (!current() || !area.current) return;
    const size = measure();
    screen.current = new Screen(size.cols, size.rows, answer => send(answer, false, true));
    hostOpen.current = false;
    hostSize.current = size;
    bucket.current = new Bucket(INPUT_BYTES_PER_SECOND, INPUT_BURST_BYTES);
    draw(n => n + 1);
    endedHere.current = false;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/terminal/${id}`);
    ws.binaryType = "arraybuffer";
    socket.current = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: "open", ticket, ...size }));
    ws.onmessage = e => {
      if (typeof e.data === "string") {
        try {
          const m = JSON.parse(e.data);
          if (m?.t === "status" && m.state === "open" && socket.current === ws) {
            // The page may have changed size while the computer was starting the shell.
            hostOpen.current = true;
            fit();
            setPhase("open");
            void refresh();
          }
        } catch { /* only status messages are text */ }
        return;
      }
      screen.current?.write(new Uint8Array(e.data as ArrayBuffer));
      schedule();
    };
    ws.onclose = e => {
      if (socket.current !== ws) return;
      socket.current = null;
      const reason = e.reason === "ended in the dashboard" ? endedHere.current ? "You ended it." : "It was ended from the Devices page." : e.reason ? e.reason[0].toUpperCase() + e.reason.slice(1) : e.code === 1006 ? "The connection to Remote Server was lost." : "The terminal ended.";
      setEnded(/[.!?]$/.test(reason) ? reason : reason + ".");
      setPhase("ended");
      void refresh();
    };
  };

  /** Ends the terminal, or stops it opening: a ticket request still on its way is dropped and a socket still connecting closed. */
  const end = () => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) {
      // The server ends it, opening or open, and closes the socket with the reason.
      endedHere.current = true;
      sendRaw({ t: "end" });
      return;
    }
    attempt.current++;
    if (ws) {
      socket.current = null;
      ws.onopen = null;
      ws.close(1000, "Ended by the person using it");
    }
    screen.current = null;
    hostOpen.current = false;
    setEnded("You ended it before it opened.");
    setPhase("ended");
    void refresh();
  };

  const endOther = async (terminal: Active) => {
    try {
      await call("DELETE", `/api/terminals/${terminal.id}`);
      toasts.add({ title: "Terminal ended", timeout: 5000 });
    } catch (e) {
      toasts.add({ title: "Couldn't end the terminal", description: e instanceof Error ? e.message : undefined, variant: "error", timeout: 0 });
    }
    void refresh();
  };

  const s = screen.current;
  const other = info?.active && phase !== "opening" && phase !== "open" ? info.active : undefined;
  const running = phase === "opening" || phase === "open";
  const canOpen = (phase === "idle" || phase === "ended") && !!info?.available && !other;
  // While no terminal can be opened, only the reason shows, and what the last one printed.
  const boxed = phase === "checking" || running || canOpen || !!s;

  // Follow the page's size.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    let timer = 0;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(fit, 150);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [boxed]);

  const live = phase === "open";
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (leavesTerminal(e)) {
      e.preventDefault();
      leave(e.currentTarget);
      return;
    }
    if (!live || e.nativeEvent.isComposing) return;
    // Ctrl+C with a selection copies it instead of interrupting.
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "c" && document.getSelection()?.toString()) return;
    const data = keyInput(e, screen.current?.appCursor ?? false);
    if (data === undefined) return;
    e.preventDefault();
    send(data);
  };
  const onInput = (e: FormEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if ((e.nativeEvent as InputEvent).isComposing) return;
    if (live && el.value) send(el.value.replace(/\n/g, "\r"));
    el.value = "";
  };
  const onComposed = (e: CompositionEvent<HTMLTextAreaElement>) => {
    if (live && e.data) send(e.data);
    e.currentTarget.value = "";
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain").replace(/\r?\n/g, "\r") ?? "";
    if (!live || !text) return;
    send(screen.current?.bracketedPaste ? `\u001b[200~${text}\u001b[201~` : text, true);
  };

  const openButton = <Button variant="primary" onClick={() => void open()}>Open terminal</Button>;

  return (
    <>
      {/* Before the first terminal, the box itself has the button. */}
      {(running || s) && (
        <SectionHeading title="PowerShell"
          actions={running ? <Button variant="destructive" onClick={end}>End terminal</Button> : canOpen && openButton} />
      )}
      <ConfirmIdentity methods={methods} description={`To open a terminal on ${name}.`}
        cancel={() => setMethods(undefined)} retry={() => { setMethods(undefined); void open(); }} />
      <DismissibleBanner show={!!problem} variant="error" title="Couldn't check this device" description={problem} />
      {other && (
        <Banner
          variant="alert"
          title="Terminal already open"
          description={`${other.user}, ${other.client || "another browser"}${other.state === "opening" ? ", opening" : ""}. End it to open a new one.`}
          action={<Banner.Action variant="secondary" onClick={() => void endOther(other)}>End terminal</Banner.Action>}
        />
      )}
      {!other && info && !info.available && (phase === "idle" || phase === "ended") && <Banner variant="alert" title={info.reason} />}
      <DismissibleBanner show={phase === "ended" && !!ended} variant="secondary" title="Terminal ended" description={ended} />
      {boxed && <div
        ref={area}
        className="relative h-[max(18rem,calc(100svh-30rem))] overflow-hidden rounded-lg bg-kumo-recessed ring ring-kumo-line terminal-screen"
        onMouseUp={() => { if (!document.getSelection()?.toString()) input.current?.focus(); }}
      >
        <span ref={probe} aria-hidden className="invisible absolute top-0 left-0 whitespace-pre">WWWWWWWWWW</span>
        {/* Typing, paste and input methods go through this field. Its text is never kept. */}
        <textarea
          ref={input}
          aria-label={`Terminal input for ${name}`}
          aria-describedby={running ? "terminal-help" : undefined}
          className="absolute top-0 left-0 size-px resize-none overflow-hidden opacity-0"
          autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false}
          disabled={!live}
          onKeyDown={onKeyDown} onInput={onInput} onCompositionEnd={onComposed} onPaste={onPaste}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        />
        {phase === "checking" || phase === "opening" ? (
          <div role="status" className="absolute inset-0 grid place-items-center p-6 text-center font-sans text-base text-kumo-subtle">
            {phase === "checking" ? "Checking availability…" : "Opening a terminal…"}
          </div>
        ) : s ? (
          <div ref={scroller} role="log" aria-live="off" aria-label={`Terminal on ${name}`} className="absolute inset-0 overflow-y-auto p-2 [&_*]:transition-none">
            {s.scrollback.map((cells, i) => <Line key={"h" + i} cells={cells} />)}
            <div className="relative">
              {s.lines.map((cells, i) => <Line key={"s" + i} cells={cells} version={s.version} />)}
              {live && s.cursorVisible && (
                <span
                  aria-hidden
                  className={focused ? "terminal-cursor absolute" : "terminal-cursor terminal-cursor-idle absolute"}
                  style={{ left: `${s.x * cell.current.width}px`, top: `${s.y * cell.current.height}px`, width: `${cell.current.width}px`, height: `${cell.current.height}px` }}
                />
              )}
            </div>
          </div>
        ) : (
          <div className="absolute inset-0 grid place-items-center p-6 font-sans">{openButton}</div>
        )}
      </div>}
      {running && <div id="terminal-help" className="flex flex-wrap items-center gap-x-6 gap-y-1.5 text-base text-kumo-subtle">
        {/* A phone or tablet without a mouse has no Ctrl key to press. */}
        <ul className="mr-auto flex flex-wrap gap-x-6 gap-y-1.5 not-any-pointer-fine:hidden">
          <li className="flex items-center gap-x-2"><Keys keys="Ctrl+C" /> <span>Interrupt or copy</span></li>
          <li className="flex items-center gap-x-2"><Keys keys="Ctrl+V" /> <span>Paste</span></li>
          <li className="flex items-center gap-x-2"><Keys keys={LEAVE_KEY} /> <span>Leave the terminal</span></li>
        </ul>
        {info?.active && phase === "open" && <p>Ends by <LocalTimestamp timestamp={info.active.endsAt} /></p>}
      </div>}
    </>
  );
}
