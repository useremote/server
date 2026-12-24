// The page's data from sign-in to sign-out: what a signed-out page holds, loading it, keeping it fresh, dropping
// answers that come too late, and clearing it. It takes fetch and a timer, so tests can put answers in any order.
import { formatDate, formatTime } from "./clock.ts";
import {
  defaultServerSettings,
  defaultSessionSettings,
  type AuditEvent,
  type AuthSettings,
  type Device,
  type HistoryEntry,
  type Me,
  type OtherDevice,
  type Passkey,
  type PersonalSettings,
  type ReleaseCheck,
  type ServerSettings,
  type Service,
  type Session,
  type SessionSettings,
  type StreamStats,
  type User,
} from "./types.ts";

export type DialogKind = "remove" | "edit-device" | "add-device" | "invite" | "disconnect" | "share";

/** Everything that belongs to the signed-in account. All of it goes when the session ends. */
export interface AccountData {
  me: Me | null;
  /** Password, authenticator app and single sign-on, for Account > Authentication. */
  authSettings: AuthSettings | null;
  devices: Device[];
  /** Sent to the server Owner: devices they have no access to. */
  otherDevices: OtherDevice[];
  /** Whether this account may add devices: the Owner, or an Admin while the Owner allows it. */
  mayAddDevices: boolean;
  /** The Owner's server policies, sent to administrators only. */
  policies: { adminsAddDevices: boolean } | undefined;
  sessions: Session[];
  users: User[];
  /** Invitations this person can approve now. */
  waiting: number;
  events: AuditEvent[];
  history: HistoryEntry[];
  passkeys: Passkey[];
  services: Service[];
  /** Remote releases on GitHub newer than this dashboard. The update button shows while there are any. */
  releases: ReleaseCheck | null;
  /** Detected streaming setup on the host, as label and value pairs. */
  hostInfo: [label: string, value: string][];
  server: ServerSettings;
  personal: PersonalSettings;
  sessionDefaults: SessionSettings;
  sessionSettings: Record<string, SessionSettings>;
  streamStats: Record<string, StreamStats>;
  /** The open dialog. `payload` stays after closing so the closing animation keeps its content. */
  dialog: { kind: DialogKind | null; payload: Record<string, string> };
  paletteOpen: boolean;
}

/** The parts that come from the backend. */
export type ServerData = Omit<AccountData, "dialog" | "paletteOpen" | "sessionSettings">;

/** A signed-out page. */
export const noAccount = (): AccountData => ({
  me: null,
  authSettings: null,
  devices: [],
  otherDevices: [],
  mayAddDevices: false,
  policies: undefined,
  sessions: [],
  users: [],
  waiting: 0,
  events: [],
  history: [],
  passkeys: [],
  services: [],
  releases: null,
  hostInfo: [],
  server: defaultServerSettings,
  personal: { ...defaultSessionSettings, theme: "system", check_updates: false, fullscreen_on_start: false },
  sessionDefaults: defaultSessionSettings,
  sessionSettings: {},
  streamStats: {},
  dialog: { kind: null, payload: {} },
  paletteOpen: false,
});

interface ServerCredential {
  id: string;
  name: string;
  kind: Passkey["kind"];
  createdAt: string;
  lastUsedAt: string | null;
}
export type ServerAuth = AuthSettings & { passkeys: ServerCredential[] };

function when(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date().toDateString() === d.toDateString() ? `today, ${formatTime(d)}` : formatDate(d);
}

/** What the server says about the account's ways to sign in, as the page holds it. */
export const authData = ({ passkeys, ...authSettings }: ServerAuth): Partial<ServerData> => ({
  passkeys: passkeys.map((p) => ({ id: p.id, name: p.name, kind: p.kind, added: when(p.createdAt), lastUsed: when(p.lastUsedAt) })),
  authSettings,
});

export interface SnapshotIo {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Runs `run` every `ms` until the returned function is called. */
  every(ms: number, run: () => Promise<void>): () => void;
  visible(): boolean;
  page: {
    /** Sets values as they are. */
    write(data: Partial<AccountData>): void;
    /** Takes in the server's answer. */
    hydrate(data: Partial<ServerData>): void;
    reachable(ok: boolean): void;
  };
}

export function createSnapshot({ fetch, every, visible, page }: SnapshotIo) {
  /** Moves on when a session ends: answers asked for before that are dropped. */
  let session = 0;
  let owner: string | undefined;
  /** Dashboard requests are numbered, and an answer below `floor` is out of date. */
  let asked = 0;
  let floor = 0;
  let stop: (() => void) | undefined;

  async function get<T>(path: string): Promise<T> {
    const res = await fetch(path, { credentials: "same-origin" });
    const data = await res.json().catch(() => null) as { error?: string } | null;
    if (!res.ok) throw new Error(data?.error ?? `The server answered ${res.status}.`);
    return data as T;
  }

  /** Puts `part` of an answer on the page, unless the session it was asked in has ended. */
  async function keep<T>(answer: Promise<T>, part: (value: T) => Partial<ServerData>): Promise<T> {
    const mine = session;
    const value = await answer;
    if (mine === session) page.hydrate(part(value));
    return value;
  }

  function quiet() {
    floor = ++asked;
    stop?.();
    stop = undefined;
  }

  /** Every way a session ends: signed out, expired or declined, and account deleted. */
  function end() {
    ++session;
    owner = undefined;
    quiet();
    page.reachable(true);
    page.write(noAccount());
  }

  function poll(run: () => Promise<void>) {
    let busy = false;
    return every(5000, async () => {
      if (!visible() || busy) return;
      busy = true;
      try { await run(); }
      finally { busy = false; }
    });
  }

  function show(data: Partial<ServerData>, request: number) {
    floor = request;
    page.hydrate(data);
    page.reachable(true);
  }

  async function checkDashboard() {
    const request = ++asked;
    const late = () => request < floor;
    try {
      const response = await fetch("/api/dashboard", { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (late()) return;
      if (response.status === 401) return end();
      if (response.status === 403) {
        const reason = await response.json() as { pendingApproval?: boolean };
        if (reason.pendingApproval) {
          const { me } = await get<{ me: Me | null }>("/api/auth/session");
          if (!late() && me?.pendingApproval) page.hydrate({ me: await signedIn(me) });
        }
      }
      if (!response.ok) { if (response.status >= 500) page.reachable(false); return; }
      const fresh = await response.json() as Partial<ServerData>;
      if (!late()) show(fresh, request);
    } catch {
      // Keep the last snapshot during an outage, and let the shell say how old it is.
      if (!late()) page.reachable(false);
    }
  }

  async function checkApproval() {
    let mine = session;
    try {
      const { me } = await get<{ me: Me | null }>("/api/auth/session");
      if (mine !== session || me?.pendingApproval) return;
      if (!me) return end();
      quiet();
      const loading = signedIn(me);
      mine = session;
      await loading;
      if (mine === session) page.hydrate({ me });
    } catch { /* Try again while the server is temporarily unavailable. */ }
  }

  /** Something changed: load the dashboard again, and keep it fresh from now on. */
  async function refresh() {
    if (owner === undefined) return;
    const request = floor = ++asked;
    const data = await get<Partial<ServerData>>("/api/dashboard");
    if (request < floor) return;
    show(data, request);
    stop ??= poll(checkDashboard);
  }

  /** After any sign-in: wait for approval, or load the account. */
  async function signedIn(me: Me): Promise<Me> {
    if (owner !== undefined && owner !== me.id) end();
    owner = me.id;
    if (me.pendingApproval) {
      quiet();
      stop = poll(checkApproval);
      return me;
    }
    const mine = session;
    await keep(get<ServerAuth>("/api/auth/settings"), authData);
    if (mine === session) await refresh();
    return me;
  }

  return { signedIn, refresh, keep, end };
}
