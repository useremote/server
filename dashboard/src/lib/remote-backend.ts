import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { notConnected, type Backend } from "./backend";
import { failed, getState, setState, snapshot } from "./store";
import { authData, type ServerAuth } from "./snapshot";
import { closeStream, connectStream, mountStream, sendKeys } from "./stream";
import { isAdmin } from "./access";
import { forgetSetupCode, setupCodeFromLink } from "./setup-code";
import type { Access, Me, OutgoingInvitation, PersonalSettings, ReleaseCheck, SignInMethods } from "./types";

type RegistrationOptions = Parameters<typeof startRegistration>[0]["optionsJSON"];
type AuthenticationOptions = Parameters<typeof startAuthentication>[0]["optionsJSON"];
/** `proof` is what the server will accept for deleting an account: "strong" (a passkey, or a password and authenticator code) or "password". */
export class ReverificationRequired extends Error {
  proof?: string;
  constructor(message: string, proof?: string) {
    super(message);
    this.proof = proof;
  }
}

type StepUpHandler = (reason: string, proof?: string) => Promise<boolean>;
let stepUpHandler: StepUpHandler | null = null;

/** The mounted "Confirm it's you" dialog registers here. Returns the function that unregisters it. */
export function setStepUpHandler(handler: StepUpHandler) {
  stepUpHandler = handler;
  return () => {
    if (stepUpHandler === handler) stepUpHandler = null;
  };
}

const LASTING = "This gives someone lasting access, so confirm your identity first.";
const ADMINISTRATOR = "This decides what can change on the device, so confirm your identity first.";
const DELETING = "Deleting an account can't be undone, so confirm your identity first.";

/** Runs an action that may need a recent sign-in. If the server asks for one, the owner confirms and it runs once more. */
export async function withStepUp<T>(action: () => Promise<T>, reason = LASTING): Promise<T> {
  try {
    return await action();
  } catch (e) {
    if (!(e instanceof ReverificationRequired) || !stepUpHandler) throw e;
    if (!(await stepUpHandler(reason, e.proof))) throw new Error("You didn't confirm it's you, so nothing changed.");
    // Asked again straight after confirming: the server wants more (a passkey or authenticator code), so say what.
    return action().catch(again => { throw again instanceof ReverificationRequired ? new Error(again.message) : again; });
  }
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (res.status === 403 && data?.reverify === true) throw new ReverificationRequired(typeof data.error === "string" ? data.error : "Confirm it's you.", typeof data.proof === "string" ? data.proof : undefined);
  if (!res.ok && Number.isInteger(data?.pinTries)) throw Object.assign(new Error(data.error), { pinTries: data.pinTries });
  if (!res.ok && data?.setupCodeNeeded === true) throw Object.assign(new Error(data.error), { setupCodeNeeded: true });
  if (!res.ok) throw new Error(data?.error ?? `The server answered ${res.status}.`);
  return data as T;
}

/** The browser's own wording for a closed or timed-out prompt is unhelpful, so say it plainly. */
async function prompt<T>(start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch (e) {
    const name = (e as { name?: string; cause?: { name?: string } })?.cause?.name ?? (e as { name?: string })?.name;
    if (name === "NotAllowedError" || name === "AbortError") throw new Error("The prompt was closed or timed out.");
    if (name === "InvalidStateError") throw new Error("This passkey or key is already added to Remote.");
    throw e instanceof Error ? e : new Error(String(e));
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
/** "Passkey 12-12-2026 14:05", in this browser's time zone. */
function datedName(kind: "passkey" | "key", d = new Date()) {
  return `${kind === "key" ? "Security key" : "Passkey"} ${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const show = (answer: Promise<ServerAuth>) => snapshot.keep(answer, authData);

type AuthStatus = { setupNeeded: boolean; setupCodeNeeded: boolean; methods: SignInMethods };
type AuthSession = AuthStatus & { passkeysWork?: boolean };
const statusOf = (s: AuthSession): AuthStatus => ({ setupNeeded: s.setupNeeded, setupCodeNeeded: !!s.setupCodeNeeded, methods: { ...s.methods, passkeysWork: s.passkeysWork } });
let status: AuthStatus = { setupNeeded: false, setupCodeNeeded: false, methods: { passkey: false, key: false, password: false } };

export async function register(path: string, body: unknown, kind: "passkey" | "key", name = "") {
  const optionsJSON = await call<RegistrationOptions>("POST", `${path}/options`, body);
  const response = await prompt(() => startRegistration({ optionsJSON }));
  return { response, passkeyName: name || datedName(kind) };
}

export async function authenticatePasskey<T>(purpose: "login" | "reverify", username?: string, method: "passkey" | "key" = "passkey") {
  const path = `/api/auth/${purpose}`;
  const optionsJSON = await call<AuthenticationOptions>("POST", `${path}/options`, { username, method });
  const response = await prompt(() => startAuthentication({ optionsJSON }));
  return call<T>("POST", `${path}/verify`, response);
}

type AuthPart = Pick<
  Backend,
  | "restoreSession"
  | "authStatus"
  | "signIn"
  | "verifyCode"
  | "signOut"
  | "createAccount"
  | "updateProfile"
  | "addPasskey"
  | "renamePasskey"
  | "deletePasskey"
  | "changePassword"
  | "startAuthenticator"
  | "confirmAuthenticator"
  | "disableAuthenticator"
  | "checkForUpdates"
>;

const auth: AuthPart = {
  async restoreSession() {
    const session = await call<AuthSession & { me: Me | null }>("GET", "/api/auth/session");
    status = statusOf(session);
    // Signed in too: the account pages ask whether passkeys work here.
    setState({ signInMethods: status.methods });
    return session.me && snapshot.signedIn(session.me);
  },

  async authStatus() {
    const session = await call<AuthSession>("GET", "/api/auth/session");
    status = statusOf(session);
    return status;
  },

  async signIn(method, username, password) {
    // Whatever the first step was, an account with an authenticator app is asked for its code next.
    const result = method === "password"
      ? await call<{ me?: Me; needsCode?: boolean }>("POST", "/api/auth/login/password", { username, password })
      : await authenticatePasskey<{ me?: Me; needsCode?: boolean }>("login", username, method);
    return result.needsCode ? "needs-code" : snapshot.signedIn(result.me!);
  },

  async verifyCode(code) {
    return snapshot.signedIn((await call<{ me: Me }>("POST", "/api/auth/login/code", { code })).me);
  },

  async signOut() {
    await call<void>("POST", "/api/auth/logout", {});
    snapshot.end();
  },

  async createAccount(name, username, password, code) {
    const setupCode = code || setupCodeFromLink() || undefined;
    try {
      const me = password !== undefined
        ? (await call<{ me: Me }>("POST", "/api/auth/setup/password", { name, username, password, setupCode })).me
        : (await call<{ me: Me }>("POST", "/api/auth/setup/verify", await register("/api/auth/setup", { name, username, setupCode }, "passkey"))).me;
      forgetSetupCode();
      return snapshot.signedIn(me);
    } catch (e) {
      // A code from an old link: forget it so the page asks for the current one.
      if ((e as { setupCodeNeeded?: boolean }).setupCodeNeeded) forgetSetupCode();
      throw e;
    }
  },

  async updateProfile(name) {
    return (await call<{ me: Me }>("PATCH", "/api/profile", { name })).me;
  },

  async addPasskey(name, kind) {
    const body = await register("/api/passkeys", { kind, name }, kind, name);
    await show(call("POST", "/api/passkeys/verify", body));
  },

  async renamePasskey(id, name) {
    await call<void>("PATCH", `/api/passkeys/${encodeURIComponent(id)}`, { name });
  },

  async deletePasskey(id) {
    await call<void>("DELETE", `/api/passkeys/${encodeURIComponent(id)}`);
  },

  async changePassword(current, next) {
    if (getState().me?.primaryOwner) await show(call("PUT", "/api/password", { current, next }));
    else {
      await call("PUT", "/api/member/password", { current, next });
      await show(call("GET", "/api/auth/settings"));
    }
  },

  async startAuthenticator() {
    return call<{ qr: string; secret: string }>("POST", "/api/totp/setup", {});
  },

  async confirmAuthenticator(code) {
    await show(call("POST", "/api/totp/verify", { code }));
  },

  async disableAuthenticator() {
    await show(call("DELETE", "/api/totp"));
  },

  async checkForUpdates() {
    // Update checks are for the Owner and Admins. The server refuses anyone else, so a User's page doesn't ask.
    if (!isAdmin(getState().me)) return { current: "", releases: [] } as unknown as ReleaseCheck;
    return call<ReleaseCheck>("GET", "/api/update");
  },
};

async function change(method: string, path: string, body?: unknown) {
  await call(method, path, body);
  await snapshot.refresh();
}

async function changePermissions(method: string, path: string, body?: unknown) {
  // Narrowing goes through at once. Widening may ask the owner to confirm it's them first.
  await withStepUp(() => call(method, path, body));
  // A successful write must not be retried because the subsequent snapshot could not load.
  await snapshot.refresh().catch(error => failed("Couldn't refresh the dashboard after updating permissions", error));
}

/** Asks the server whether this session may still do something on the device. Every request and message is checked again there. */
export async function checkAllowed(deviceId: string, action: "terminal" | "files" | "clipboard" | "elevated" | "input"): Promise<boolean> {
  const res = await fetch("/api/devices/" + encodeURIComponent(deviceId) + "/allowed?action=" + action, { credentials: "same-origin", cache: "no-store" });
  return res.status === 204;
}

export async function setSessionAccess(sessionId: string, level: Access): Promise<void> {
  // The page asks first, so a revoked permission is said plainly instead of failing halfway.
  const deviceId = getState().sessions.find(s => s.id === sessionId)?.deviceId;
  if (deviceId && level !== "view" && !(await checkAllowed(deviceId, level === "full" ? "elevated" : "input")))
    throw new Error("Your account can't use " + (level === "full" ? "elevated keys" : "Control") + " on this device any more.");
  return withStepUp(() => change("POST", "/api/sessions/" + encodeURIComponent(sessionId) + "/access", { level }),
    "Confirm your identity to raise session access.");
}

const devices = {
  setSessionAccess,
  refreshDashboard: snapshot.refresh,
  approveInvite: (id, userId) => withStepUp(() => change("POST", "/api/invitations/" + encodeURIComponent(id) + "/approve", { userId })),
  declineInvite: (id, userId) => change("POST", "/api/grants/" + encodeURIComponent(id) + "/decline", { userId }),
  async changeUsername(username) {
    const result = await withStepUp(() => call<{ username: string }>("PUT", "/api/account/username", { username }),
      "Changing your username changes how you sign in, so confirm your identity first.");
    await snapshot.keep(call<{ me: Me | null }>("GET", "/api/auth/session"), ({ me }) => (me ? { me } : {}));
    await snapshot.refresh();
    return result.username;
  },
  async renameUser(accountId, username) {
    const result = await withStepUp(() => call<{ username: string }>("PUT", "/api/users/" + encodeURIComponent(accountId) + "/username", { username }),
      "Changing someone's username changes how they sign in, so confirm your identity first.");
    await snapshot.refresh();
    return result.username;
  },
  async deleteOwnAccount(confirm) {
    await withStepUp(() => call("DELETE", "/api/account", { confirm }), DELETING);
    snapshot.end();
  },
  async deleteUser(accountId, confirm) {
    await withStepUp(() => call("DELETE", "/api/users/" + encodeURIComponent(accountId), { confirm }), DELETING);
    await snapshot.refresh();
  },
  checkAllowed,
  async transferOwnership(userId, confirm) {
    // The typed username is the confirmation: the page asks for it before this is called.
    await snapshot.keep(withStepUp(() => call<{ me: Me | null }>("POST", "/api/owner/transfer", { userId, confirm }),
      "Handing over ownership is lasting, so confirm your identity first."), ({ me }) => (me ? { me } : {}));
    await snapshot.refresh();
  },
  createPairingCode: removeAfter => withStepUp(() => call("POST", "/api/devices/codes", { removeAfter }),
    "Whoever uses this code pairs a device with your dashboard, so confirm your identity first."),
  setPairingRemoveAfter: (id, removeAfter) => call("PATCH", "/api/devices/codes/" + encodeURIComponent(id), { removeAfter }),
  cancelPairingCode: id => call("DELETE", "/api/devices/codes/" + encodeURIComponent(id)).then(() => {}, () => {}),
  setDeviceExpiry: (id, removeAfter) => withStepUp(() => change("PATCH", "/api/devices/" + encodeURIComponent(id) + "/expiry", { removeAfter })),
  answerPrompt: (deviceId, id, approve) => withStepUp(() => call("POST", "/api/devices/" + encodeURIComponent(deviceId) + "/prompt", { id, approve }), ADMINISTRATOR),
  confirmPermissionPrompts: (deviceId, code) => withStepUp(() => change("POST", "/api/devices/" + encodeURIComponent(deviceId) + "/permission-prompts", { code }), ADMINISTRATOR),
  savePolicies: policies => withStepUp(() => change("PUT", "/api/policies", policies)),
  removeDevice: id => change("DELETE", "/api/devices/" + id),
  setDevicePerson: (id, account, edit) => changePermissions("PUT", "/api/devices/" + encodeURIComponent(id) + "/people/" + encodeURIComponent(account), edit),
  removeDevicePerson: (id, account) => change("DELETE", "/api/devices/" + encodeURIComponent(id) + "/people/" + encodeURIComponent(account)),
  transferDevice: (id, accountId, keepAccess) => withStepUp(() => change("POST", "/api/devices/" + encodeURIComponent(id) + "/owner", { accountId, keepAccess })),
  editDevice: (id, name, type, organization) => change("PATCH", "/api/devices/" + id, { name, type, organization }),
  saveDeviceSettings: (id, settings, name) => change("PATCH", "/api/devices/" + id, { settings, name }),
  saveDevicePolicy: (id, policy) => changePermissions("PUT", "/api/devices/" + encodeURIComponent(id) + "/policy", policy),
  saveUserPermissions: (id, edits) => changePermissions("PUT", "/api/users/" + encodeURIComponent(id) + "/permissions", edits),
  async savePreferences(settings) {
    await snapshot.keep(call<PersonalSettings>("PUT", "/api/preferences", settings), (personal) => ({ personal }));
  },
  saveServer: settings => withStepUp(() => change("PUT", "/api/settings", settings), "Asking for your passkey less often needs a recent sign-in."),
  async inviteUser(req) {
    const result = await withStepUp(() => call<{ url: string; pin: string }>("POST", "/api/invitations", req));
    await snapshot.refresh();
    return result;
  },
  listInvitations: async () => (await call<{ invitations: OutgoingInvitation[] }>("GET", "/api/invitations")).invitations,
  copyInvitation: async (id, what) => {
    const result = await withStepUp(() => call<{ url?: string; pin?: string }>("POST", "/api/invitations/" + encodeURIComponent(id) + "/copy", { what }),
      "Copying an invitation hands out access, so confirm your identity first.");
    return (what === "link" ? result.url : result.pin) ?? "";
  },
  deleteInvitation: id => change("DELETE", "/api/invitations/" + encodeURIComponent(id)),
  connect: (id, access, phase, signal, replaceSession) => connectStream(id, access, signal, phase, undefined, replaceSession),
  mountStream,
  async endOwnSession(id) { closeStream(id); },
  async sendKeys(id, combo) { sendKeys(id, combo); },
  disconnect: id => change("DELETE", "/api/sessions/" + id),
  deleteHistorySession: id => withStepUp(() => change("DELETE", "/api/history/sessions/" + encodeURIComponent(id)), "Deleting history needs a recent sign-in."),
  clearHistory: () => withStepUp(() => change("DELETE", "/api/history/sessions", { confirm: "clear" }), "Clearing history needs a recent sign-in."),
  clearActivity: () => withStepUp(() => change("DELETE", "/api/history/activity", { confirm: "clear" }), "Clearing activity needs a recent sign-in."),
  approveSession: id => change("POST", "/api/sessions/" + id + "/approve"),
} satisfies Partial<Backend>;

export const remoteBackend = new Proxy({ ...auth, ...devices } as Backend, {
  get: (target, key: keyof Backend) => (key in target ? target[key] : notConnected[key]),
});
