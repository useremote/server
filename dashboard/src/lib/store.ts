// App state. One external store keeps the bundle free of a state library.
// It starts empty. Real data comes in through `hydrate()`, and every change goes through `backend`.
import { changeSetting } from "./settings";
import { useSyncExternalStore } from "react";
import { createKumoToastManager } from "@cloudflare/kumo/components/toast";
import { backend, ConfirmationCancelled, type InviteRequest } from "./backend";
import {
  defaultDeviceSettings,
  defaultServerSettings,
  defaultSessionSettings,
  normalizeSettings,
  type SignInMethods,
  type Device,
  type DevicePersonEdit,
  type DevicePolicy,
  type DeviceSettings,
  type DeviceType,
  type PersonalSettings,
  type Me,
  type ServerSettings,
  type Session,
  type SessionSettings,
  type UserPermissionEdit,
} from "./types";
import { createSnapshot, noAccount, type AccountData, type DialogKind, type ServerData } from "./snapshot";
import { markReachable, markUnreachable } from "./reachability";

export interface State extends AccountData {
  /** False until the startup session check finishes, so the sign-in page never flashes for a signed-in user. */
  authReady: boolean;
  /** No account exists yet: the sign-in page opens in create-account mode. */
  setupNeeded: boolean;
  /** Creating the Owner needs the setup code from the Remote Server app (not from this computer in local mode). */
  setupCodeNeeded: boolean;
  /** Which sign-in methods are set up, for the signed-out page. */
  signInMethods: SignInMethods;
}

// Pins and per-device stream preferences are this browser's choices, so they live in localStorage.
const PINS = "remote.pins";
const STREAM_PREFS = "remote.sessionSettings.v2";
const readPreference = <T,>(key: string, legacyKey: string, fallback: T): T => {
  try {
    const value = localStorage.getItem(key) ?? localStorage.getItem(legacyKey);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
};
/** Stored per-device choices, kept only where they still name a known setting of the right type. */
function readStreamPreferences(user: Me | null): Record<string, SessionSettings> {
  if (!user || user.pendingApproval) return {};
  const key = STREAM_PREFS + "." + user.id;
  const stored = readPreference<Record<string, unknown>>(key, user.primaryOwner ? STREAM_PREFS : key, {});
  return Object.fromEntries(Object.entries(stored).map(([id, raw]) => [id, normalizeSettings(defaultSessionSettings, raw)]));
}
const pins = new Set<string>(readPreference<string[]>(PINS, "relay.pins", []));

let state: State = {
  ...noAccount(),
  authReady: false,
  setupNeeded: false,
  setupCodeNeeded: false,
  signInMethods: { passkey: false, key: false, password: false },
};

const listeners = new Set<() => void>();

export function getState() {
  return state;
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const next = typeof patch === "function" ? patch(state) : patch;
  const previousUser = state.me;
  state = { ...state, ...next };
  if (previousUser?.id !== state.me?.id) availability.clear();
  if (previousUser?.id !== state.me?.id || previousUser?.pendingApproval !== state.me?.pendingApproval)
    state.sessionSettings = readStreamPreferences(state.me);
  if ("sessionSettings" in next && state.me) {
    localStorage.setItem(STREAM_PREFS + "." + state.me.id, JSON.stringify(state.sessionSettings));
  }
  listeners.forEach((l) => l());
}

/** Load real data. Pass any subset; omitted keys keep their current value. Pins from this browser are applied to devices. */
/** The old value when the new one is equal, so forms keyed on it keep their edits across a refresh. */
function same<T>(old: T | undefined, next: T): T {
  return old !== undefined && JSON.stringify(old) === JSON.stringify(next) ? old : next;
}

const availability = new Map<string, { online: boolean; changed: number; lastAlert: number }>();

/** As long as the server waits before it tells the owner (server/presence.ts): a restart or a short drop is no news. */
const OFFLINE_AFTER = 2 * 60_000;

// Require two polls to agree, and coalesce flapping hosts for one minute.
function observeAvailability(devices: Device[]) {
  const now = Date.now();
  const tracked = new Set<string>();
  for (const d of devices) {
    if (!d.organization?.notify) continue;
    tracked.add(d.id);
    const online = d.status !== "offline";
    const prior = availability.get(d.id);
    if (!prior) availability.set(d.id, { online, changed: 0, lastAlert: 0 });
    else if (prior.online === online) prior.changed = 0;
    else if (!prior.changed) prior.changed = now;
    else if (now - prior.changed >= (online ? 4000 : OFFLINE_AFTER) && now - prior.lastAlert >= 60000) {
      toasts.add({ title: d.name + (online ? " is online again" : " is offline"), timeout: 5000 });
      availability.set(d.id, { online, changed: 0, lastAlert: now });
    }
  }
  for (const id of availability.keys()) if (!tracked.has(id)) availability.delete(id);
}

export function hydrate(data: Partial<ServerData>) {
  if (data.devices) {
    observeAvailability(data.devices);
    // A removed device (a temporary one that expired, too) takes its stream preferences with it.
    const active = new Set(data.devices.map(d => d.id));
    const ended = state.devices.filter(d => !active.has(d.id));
    if (ended.length) {
      const preferences = { ...state.sessionSettings };
      for (const device of ended) delete preferences[device.id];
      setState({ sessionSettings: preferences });
    }
  }
  if (data.devices)
    data = {
      ...data,
      devices: data.devices.map((d) => {
        const old = state.devices.find((o) => o.id === d.id);
        const next = { ...d, pinned: d.pinned || pins.has(d.id),
          settings: same(old?.settings, normalizeSettings(defaultDeviceSettings, d.settings)), policy: same(old?.policy, d.policy) };
        return same(old, next);
      }),
    };
  if (data.server)
    data = {
      ...data,
      server: same(state.server, normalizeSettings(defaultServerSettings, data.server)),
    };
  if (data.personal)
    data = {
      ...data,
      personal: same(state.personal, data.personal),
      sessionDefaults: same(state.sessionDefaults, normalizeSettings(defaultSessionSettings, data.personal)),
    };
  setState(data);
}

/** The session's data: loading, polling and clearing. */
export const snapshot = createSnapshot({
  fetch: (path, init) => fetch(path, init),
  every: (ms, run) => {
    const timer = setInterval(run, ms);
    return () => clearInterval(timer);
  },
  visible: () => document.visibilityState === "visible",
  page: { write: setState, hydrate, reachable: (ok) => (ok ? markReachable() : markUnreachable()) },
});

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Subscribe to a slice. Selectors must return values already in state (no new objects). */
export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export const toasts = createKumoToastManager();

// ---------- helpers ----------

export const deviceById = (id: string | undefined) => state.devices.find((d) => d.id === id);
export const sessionForDevice = (id: string) => state.sessions.find((s) => s.deviceId === id);
export const isMine = (s: Session) => !!state.me && (s.userId ? s.userId === state.me.id : s.user === state.me.name);

export function openDialog(kind: DialogKind, payload: Record<string, string> = {}) {
  setState({ dialog: { kind, payload }, paletteOpen: false });
}

export function closeDialog() {
  setState((s) => ({ dialog: { ...s.dialog, kind: null } }));
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Show an error toast for a failed backend call. It stays until closed; failing again replaces it instead of adding another. */
export function failed(title: string, err: unknown) {
  if (err instanceof ConfirmationCancelled) return;
  toasts.add({ id: "failed: " + title, title, description: reason(err), variant: "error", timeout: 0 });
}

/** Run a backend call, toast on success or failure, and resolve to whether it worked. */
export async function run(call: () => Promise<unknown>, onError: string, onSuccess?: string): Promise<boolean> {
  try {
    await call();
    if (onSuccess) toasts.add({ title: onSuccess, timeout: 5000 });
    return true;
  } catch (e) {
    failed(onError, e);
    return false;
  }
}

function updateDevice(id: string, patch: Partial<Device>) {
  setState((s) => ({ devices: s.devices.map((d) => (d.id === id ? { ...d, ...patch } : d)) }));
}

// ---------- actions ----------
// Status changes (online, offline, connected) are never guessed here. They come from the backend via hydrate().

export const actions = {
  /** Startup: ask the backend for an existing session. No backend means nobody is signed in. */
  async restoreSession() {
    let me: Me | null = null;
    try {
      me = await backend.restoreSession();
      if (!me) await actions.refreshAuthStatus();
    } catch (e) {
      failed("Couldn't check your sign-in", e);
    }
    setState({ me, authReady: true });
  },

  /** For the signed-out page: is there an account yet, and which methods are set up. */
  async refreshAuthStatus() {
    try {
      const { setupNeeded, setupCodeNeeded, methods } = await backend.authStatus();
      setState({ setupNeeded, setupCodeNeeded, signInMethods: methods });
    } catch {
      // Without a backend the page still shows every method; each one explains itself on use.
    }
  },

  /** Resolves to "ok", or "code" when the authenticator code is needed next. Throws what went wrong, for the page to show. */
  async signIn(method: "passkey" | "key" | "password", username: string, password?: string): Promise<"ok" | "code"> {
    const result = await backend.signIn(method, username, password);
    if (result === "needs-code") return "code";
    setState({ me: result });
    return "ok";
  },

  async verifyCode(code: string) {
    setState({ me: await backend.verifyCode(code) });
  },

  async createAccount(name: string, username: string, password?: string, setupCode?: string) {
    const me = await backend.createAccount(name, username, password, setupCode);
    setState({ me, setupNeeded: false, setupCodeNeeded: false });
  },

  async updateProfile(name: string) {
    try {
      await snapshot.keep(backend.updateProfile(name), (me) => ({ me }));
      toasts.add({ title: "Profile saved", timeout: 5000 });
      return true;
    } catch (e) {
      failed("Couldn't save your profile", e);
      return false;
    }
  },

  addPasskey: (name: string, kind: "passkey" | "key") =>
    kind === "key"
      ? run(() => backend.addPasskey(name, kind), "Couldn't add the security key", "Security key added")
      : run(() => backend.addPasskey(name, kind), "Couldn't add the passkey", "Passkey added"),

  /** Resolves to what went wrong, for the open dialog to show, or to undefined. */
  async changePassword(current: string, next: string): Promise<string | undefined> {
    try {
      await backend.changePassword(current, next);
      toasts.add({ title: current ? "Password updated" : "Password set", timeout: 5000 });
    } catch (e) {
      return e instanceof ConfirmationCancelled ? "" : reason(e);
    }
  },

  async startAuthenticator() {
    try {
      return await backend.startAuthenticator();
    } catch (e) {
      failed("Couldn't set up the authenticator app", e);
      return null;
    }
  },

  confirmAuthenticator: (code: string) => run(() => backend.confirmAuthenticator(code), "Couldn't turn on the authenticator app", "Authenticator app is on"),
  disableAuthenticator: () => run(() => backend.disableAuthenticator(), "Couldn't turn off the authenticator app", "Authenticator app is off"),

  async signOut() {
    if (await run(() => backend.signOut(), "Couldn't sign out")) void actions.refreshAuthStatus();
  },

  togglePin(id: string) {
    const d = deviceById(id);
    if (!d) return;
    if (d.pinned) pins.delete(id);
    else pins.add(id);
    localStorage.setItem(PINS, JSON.stringify([...pins]));
    updateDevice(id, { pinned: !d.pinned });
  },

  async editDevice(id: string, name: string, type: DeviceType, organization: Device["organization"], quiet = false) {
    const d = deviceById(id);
    if (!d?.manages) return false;
    const ok = await run(() => backend.editDevice(id, name.trim() || d.name, type, organization), "Couldn't update the device", quiet ? undefined : "Device updated");
    if (ok) updateDevice(id, { name: name.trim() || d.name, type, organization });
    return ok;
  },

  async saveDeviceSettings(id: string, settings: DeviceSettings, name: string, quiet = false) {
    const d = deviceById(id);
    if (!d?.manages) return false;
    const ok = await run(() => backend.saveDeviceSettings(id, settings, name.trim() || d.name), "Couldn't save the settings", quiet ? undefined : "Settings saved");
    if (ok) updateDevice(id, { settings, name: name.trim() || d.name });
    return ok;
  },

  removeDevice: (id: string) => run(() => backend.removeDevice(id), "Couldn't remove the device", "Device removed"),
  setDevicePerson: (id: string, accountId: string, edit: DevicePersonEdit) =>
    run(() => backend.setDevicePerson(id, accountId, edit), "Couldn't save their access", "Access saved"),
  removeDevicePerson: (id: string, accountId: string) => run(() => backend.removeDevicePerson(id, accountId), "Couldn't remove their access", "Access removed"),
  transferDevice: (id: string, accountId: string, keepAccess: boolean) =>
    run(() => backend.transferDevice(id, accountId, keepAccess), "Couldn't transfer the device", "Device transferred"),
  saveDevicePolicy: (id: string, policy: DevicePolicy, quiet = false) => run(() => backend.saveDevicePolicy(id, policy), "Couldn't save the device policy", quiet ? undefined : "Device policy saved"),

  async refreshDashboard() {
    await run(() => backend.refreshDashboard(), "Couldn't refresh devices");
  },
  approveInvite: (id: string, userId: string) => run(() => backend.approveInvite(id, userId), "Couldn't approve access", "Access approved"),
  declineInvite: (id: string, userId: string) => run(() => backend.declineInvite(id, userId), "Couldn't decline", "Declined"),
  transferOwnership: (userId: string, confirm: string) => run(() => backend.transferOwnership(userId, confirm), "Couldn't hand over ownership", "Ownership handed over"),
  changeUsername: (username: string) => run(() => backend.changeUsername(username), "Couldn't change the username", "Username changed"),
  renameUser: (accountId: string, username: string) => run(() => backend.renameUser(accountId, username), "Couldn't change the username", "Username changed"),
  deleteOwnAccount: (confirm: string) => run(() => backend.deleteOwnAccount(confirm), "Couldn't delete your account", "Your account was deleted"),
  deleteUser: (accountId: string, confirm: string) => run(() => backend.deleteUser(accountId, confirm), "Couldn't delete the account", "Account deleted"),
  /** Asks the server first: false means do nothing, and the page says why. The server checks again on the action itself. */
  async allowed(deviceId: string, action: "terminal" | "files" | "clipboard" | "elevated" | "input", what = "do that") {
    try {
      if (await backend.checkAllowed(deviceId, action)) return true;
    } catch { /* The server can't be reached: the action itself will fail clearly. */ return true; }
    toasts.add({ title: "Your account can't " + what + " on this device any more", timeout: 6000 });
    return false;
  },
  saveUserPermissions: (id: string, edits: UserPermissionEdit) =>
    run(() => backend.saveUserPermissions(id, edits), "Couldn't save permissions", "Permissions saved"),
  savePreferences: (settings: Partial<PersonalSettings>, quiet = false) =>
    run(() => backend.savePreferences(settings), "Couldn't save preferences", quiet ? undefined : "Preferences saved"),

  async disconnect(sessionId: string) {
    const ses = state.sessions.find((s) => s.id === sessionId);
    if (!ses || !state.me || ses.canDisconnect === false) return;
    const d = deviceById(ses.deviceId);
    // The server decides who may end whose session; this only keeps buttons from asking for what can't work.
    if (ses.canDisconnect === undefined && !d?.manages && (!isMine(ses) || ses.pending)) return;
    const onError = ses.pending ? "Couldn't deny the request" : "Couldn't end the session";
    if (await run(() => backend.disconnect(sessionId), onError, ses.pending ? "Connection denied" : "Session ended"))
      setState((s) => ({ sessions: s.sessions.filter((x) => x.id !== sessionId) }));
  },

  approveSession(sessionId: string) {
    const pending = state.sessions.find(s => s.id === sessionId && s.pending);
    if (!pending || !deviceById(pending.deviceId)?.manages) return;
    return run(() => backend.approveSession(sessionId), "Couldn't approve the session", "Session approved");
  },

  endOwnSession: (deviceId: string) => run(() => backend.endOwnSession(deviceId), "Couldn't end the session"),
  deleteHistorySession: (id: string) => run(() => backend.deleteHistorySession(id), "Couldn't delete the session", "Session deleted from history"),
  clearHistory: () => run(() => backend.clearHistory(), "Couldn't clear the session history", "Session history cleared"),
  clearActivity: () => run(() => backend.clearActivity(), "Couldn't clear the activity", "Activity cleared"),
  async sendKeys(deviceId: string, combo: string) {
    // Elevated keys: asked first, and checked again by the server on the message itself.
    if (!(await actions.allowed(deviceId, "elevated", "send these keys"))) return false;
    return run(() => backend.sendKeys(deviceId, combo), `Couldn't send ${combo}`);
  },

  /** Resolves to the invitation result, or null when it failed. The link is for the dialog to show. */
  async inviteUser(req: InviteRequest): Promise<{ url: string } | null> {
    try {
      const result = await backend.inviteUser(req);
      return result;
    } catch (e) {
      failed("Couldn't create the invite link", e);
      return null;
    }
  },

  async renamePasskey(id: string, name: string) {
    if (!name.trim()) return;
    if (await run(() => backend.renamePasskey(id, name.trim()), "Couldn't rename the passkey"))
      setState((s) => ({ passkeys: s.passkeys.map((p) => (p.id === id ? { ...p, name: name.trim() } : p)) }));
  },

  async deletePasskey(id: string) {
    if (await run(() => backend.deletePasskey(id), "Couldn't delete the passkey", "Passkey deleted")) setState((s) => ({ passkeys: s.passkeys.filter((p) => p.id !== id) }));
  },

  /** `quiet` leaves the "saved" toast to a page that saves several things at once. */
  async saveServer(next: ServerSettings, quiet = false) {
    return snapshot.keep(run(() => backend.saveServer(next), "Couldn't save the settings", quiet ? undefined : "Settings saved"),
      (saved) => (saved ? { server: next } : {}));
  },

  /** A failed check still shows the update button, which then says what went wrong. */
  async checkForUpdates() {
    if (!state.me || state.me.pendingApproval || !state.personal.check_updates) return;
    await snapshot.keep(
      backend.checkForUpdates().catch((e) => ({ current: "", releases: [], error: reason(e) })),
      (releases) => ({ releases }),
    );
  },

  setSessionSetting<K extends keyof SessionSettings>(deviceId: string, key: K, value: SessionSettings[K]) {
    setState((s) => ({ sessionSettings: { ...s.sessionSettings, [deviceId]: changeSetting(s.sessionSettings[deviceId] ?? s.sessionDefaults, key, value) } }));
  },


  clearSessionSettings(deviceId: string) {
    const sessionSettings = { ...state.sessionSettings };
    delete sessionSettings[deviceId];
    setState({ sessionSettings });
  },

};

export function sessionSettingsFor(deviceId: string) {
  return state.sessionSettings[deviceId] ?? state.sessionDefaults;
}
