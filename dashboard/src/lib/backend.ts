// Dashboard boundary for the same-origin server and stream client.
import type { Access, ConnectPhase, Device, DeviceSettings, DeviceType, Me, PersonalSettings, ReleaseCheck, ServerSettings, SignInMethods, DevicePersonEdit } from "./types";
import type { DevicePolicy, OutgoingInvitation, UserPermissionEdit } from "./types";

/** A password sign-in may need the authenticator code next; single sign-on leaves the page. */
export type SignInResult = Me | "needs-code";

/**
 * An invitation. The Owner or an Admin copies the link and sends it; it works once, for ten minutes. Whoever opens it
 * chooses a username and a way to sign in, then waits for approval. Only the Owner invites an Admin, who has every
 * permission on every device, so those fields are left out then.
 */
export interface InviteRequest {
  /** Devices they get, which may be none. */
  deviceIds: string[];
  /** Control ("user") or View only ("view"). */
  access: "user" | "view";
  /** What the person is given beyond viewing or controlling. Off unless set. */
  permissions?: { clipboard?: boolean; files?: boolean; elevated?: boolean; terminal?: boolean };
  /** A whole number from 1 to 8760. Set, the person loses access after that many hours from approval. */
  hours?: number;
  role?: "Admin" | "User";
  delivery: "copy";
}

/** Automatic removal in device settings: never, or after 1 hour, 1 day or 7 days. */
export type RemoveAfter = "never" | "1h" | "1d" | "7d";
export const REMOVE_AFTER: Record<RemoveAfter, string> = { never: "Never", "1h": "1 hour", "1d": "1 day", "7d": "7 days" };

/** A pairing code from Add device (RMT1-...), its remote-host://pair link, and how long it works. Secret: shown in the
 * dialog only, never stored or logged. */
/** `elsewhere`: other computers can use the code. */
export type PairingSetup = { elsewhere?: boolean; id: string; code: string; link: string; expiresIn: number; pinned: boolean };

export interface Backend {
  // devices
  /** A new pairing code for Add device, replacing this account's last one. May ask to confirm it's you first. */
  createPairingCode(): Promise<PairingSetup>;
  /** Withdraws the code if it is still unused. Never fails. */
  cancelPairingCode(id: string): Promise<void>;
  /** Changes when a computer paired for a limited time is removed, or keeps it ("never"). May ask to confirm it's you. */
  setDeviceExpiry(id: string, removeAfter: RemoveAfter): Promise<void>;
  /** Answers a Windows permission prompt on a device you own. */
  answerPrompt(deviceId: string, id: string, approve: boolean): Promise<void>;
  /** The code the device showed when remote answers were turned on there. */
  confirmPermissionPrompts(deviceId: string, code: string): Promise<void>;
  /** The Owner's server policy: whether Admins may add devices. */
  savePolicies(policies: { adminsAddDevices: boolean }): Promise<void>;
  editDevice(id: string, name: string, type: DeviceType, organization: Device["organization"]): Promise<void>;
  saveDeviceSettings(id: string, settings: DeviceSettings, name: string): Promise<void>;
  saveDevicePolicy(id: string, policy: DevicePolicy): Promise<void>;
  removeDevice(id: string): Promise<void>;
  refreshDashboard(): Promise<void>;

  // sessions
  /** Resolves when the stream is ready. Call `onPhase` as it moves through approval and connecting. */
  connect(deviceId: string, access: Access, onPhase: (phase: ConnectPhase) => void, signal: AbortSignal, replaceSession?: string): Promise<void>;
  endOwnSession(deviceId: string): Promise<void>;
  disconnect(sessionId: string): Promise<void>;
  setSessionAccess(sessionId: string, level: Access): Promise<void>;
  approveSession(sessionId: string): Promise<void>;
  /** Mounts the remote stream into `el` and returns a cleanup function. */
  mountStream(deviceId: string, el: HTMLElement, access: Access): (() => void) | void;
  sendKeys(deviceId: string, combo: string): Promise<void>;
  /** Owner only. Deletes one ended session from history. The deletion is recorded as a security event. */
  deleteHistorySession(id: string): Promise<void>;
  /** Owner only. Deletes every ended session from history. Events are kept, and the clearing is recorded. */
  clearHistory(): Promise<void>;
  /** Owner only. Deletes ordinary activity events. Security events are never deleted, and the clearing is recorded as one. */
  clearActivity(): Promise<void>;

  // access
  /** Resolves with `url` when `delivery` is "copy". */
  inviteUser(req: InviteRequest): Promise<{ url: string; pin: string }>;
  approveInvite(id: string, userId: string): Promise<void>;
  /** Turns down what `userId` is waiting for. `id` is a grant's, or the account's for everything it waits for. */
  declineInvite(id: string, userId: string): Promise<void>;
  /** Owner only: makes this approved account the Owner, and the old Owner an Admin. Asks the Owner to confirm it's them. `confirm` is the new Owner's username, typed. */
  transferOwnership(userId: string, confirm: string): Promise<void>;
  /** Your own username. The old one is kept on the account and reserved for 30 days. Asks you to confirm it's you. */
  changeUsername(username: string): Promise<string>;
  /** Another account's username: the Owner for anyone, an Admin for a User. */
  renameUser(accountId: string, username: string): Promise<string>;
  /** Deletes your own account after typing its username and confirming with a passkey or authenticator code. The Owner can't until ownership moves. */
  deleteOwnAccount(confirm: string): Promise<void>;
  /** Deletes another account: the Owner any, an Admin a User. Needs the typed username and a passkey or authenticator code. */
  deleteUser(accountId: string, confirm: string): Promise<void>;
  /** Asks the server whether this session may still do something on the device. The server checks again on every request and message. */
  checkAllowed(deviceId: string, action: "terminal" | "files" | "clipboard" | "elevated" | "input"): Promise<boolean>;
  saveUserPermissions(id: string, edits: UserPermissionEdit): Promise<void>;
  savePreferences(settings: Partial<PersonalSettings>): Promise<void>;
  /** Gives one person access to a device, or changes what they have on it. */
  setDevicePerson(deviceId: string, accountId: string, edit: DevicePersonEdit): Promise<void>;
  removeDevicePerson(deviceId: string, accountId: string): Promise<void>;
  /** The device's owner hands it to another Admin or the server Owner, and keeps or gives up their own access. */
  transferDevice(deviceId: string, accountId: string, keepAccess: boolean): Promise<void>;
  /** Invitations nobody has used yet: every one for the Owner, an Admin's own for an Admin. */
  listInvitations(): Promise<OutgoingInvitation[]>;
  /** The link or the PIN of one invitation, to copy. May ask the person to confirm it's them. */
  copyInvitation(id: string, what: "link" | "pin"): Promise<string>;
  /** Deletes an invitation nobody has used yet. Its link and PIN stop working. */
  deleteInvitation(id: string): Promise<void>;
  renamePasskey(id: string, name: string): Promise<void>;
  deletePasskey(id: string): Promise<void>;
  /** Called once at startup. Resolve with the signed-in user if a session already exists, or null. */
  restoreSession(): Promise<Me | null>;
  /** Resolve with the signed-in user, "needs-code" for the authenticator step, or reject with a message to show. */
  signIn(method: "passkey" | "key" | "password", username: string, password?: string): Promise<SignInResult>;
  /** The six-digit authenticator code after a password. */
  verifyCode(code: string): Promise<Me>;
  signOut(): Promise<void>;
  /** For the signed-out page: whether an account exists yet, and which sign-in methods are set up. Ask after restoreSession(). */
  authStatus(): Promise<{ setupNeeded: boolean; setupCodeNeeded: boolean; methods: SignInMethods }>;
  /**
   * The first account, the Owner: with a passkey, or with a password when one is given, then sign in. `setupCode` is
   * the code from the Remote Server app when the server asks for one; without it the code from the app's link is used.
   */
  createAccount(name: string, username: string, password?: string, setupCode?: string): Promise<Me>;
  updateProfile(name: string): Promise<Me>;
  // The methods below update `passkeys` and `authSettings` through hydrate().
  /** Create another passkey, or a security key, for the signed-in owner. An empty name gets a dated one. */
  addPasskey(name: string, kind: "passkey" | "key"): Promise<void>;
  /** Leave `current` empty when no password is set yet. */
  changePassword(current: string, next: string): Promise<void>;
  /** Authenticator app setup, step 1: the QR code (a data: URL) and the key to type in. */
  startAuthenticator(): Promise<{ qr: string; secret: string }>;
  confirmAuthenticator(code: string): Promise<void>;
  disableAuthenticator(): Promise<void>;

  // server
  /** Releases on GitHub newer than this dashboard, newest first. The Owner and Admins only. The dashboard cannot install them; its owner updates the deployment. */
  checkForUpdates(): Promise<ReleaseCheck>;
  saveServer(settings: ServerSettings): Promise<void>;
}

export class NotConnectedError extends Error {
  constructor() {
    super("The dashboard isn't connected to Remote Server. Reload the page.");
  }
}

/** The person closed "Confirm it's you". They know nothing changed, so no message follows. */
export class ConfirmationCancelled extends Error {
  constructor() {
    super("You didn't confirm it's you, so nothing changed.");
  }
}

export const notConnected = new Proxy({} as Backend, {
  get: (_t, key) =>
    key === "mountStream"
      ? () => undefined
      : key === "restoreSession"
        ? () => Promise.resolve(null)
        : () => Promise.reject(new NotConnectedError()),
});

export let backend: Backend = notConnected;
export function connectBackend(impl: Backend) {
  backend = impl;
}
