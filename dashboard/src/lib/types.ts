// Data shapes for every screen. The app starts with no records: real data arrives through
// `hydrate()` in store.ts, filled by your Backend implementation (see backend.ts).

import { migrateStreamSettings } from "./stream-policy.ts";

export type DeviceType = "desktop" | "laptop" | "server" | "mini-pc" | "monitor" | "tv" | "console" | "tablet" | "phone" | "vm";
export type DeviceStatus = "online" | "connected" | "offline";

export type SecureDesktop = "uac" | "locked" | "other";
/** An open Windows permission prompt. `consent` is a plain Yes or No; `other` needs an Administrative session. Only those sessions get the rest. */
export type UacPrompt = { kind: "consent" | "other"; id?: string; version?: number };
/** What is missing before this session can use the lock screen of a locked computer. */
export type LockNeeds = "helper" | "update" | "setting" | "access" | "control";
export const lockNeedsValues: readonly LockNeeds[] = ["helper", "update", "setting", "access", "control"];
/** The lock screen this session can use. Each time the computer locks it is another one, and each picture another version. */
export type LockScreen = { id: string; version: number };

export interface Health {
  enabled: boolean;
  /** What the computer allows at most, set by an administrator there (owner only): View only, Control or Administrative. */
  level?: "view" | "control" | "administrative";
  /** Seconds since the host computer started. */
  uptime?: number;
  /** Seconds since the engine was started, only while it runs. */
  engineUptime?: number;
  /** Seconds since the Remote host app started. */
  appUptime?: number;
  cpu?: number;
  memory?: number;
  /** What the engine encodes (owner only). `gpus` lists the GPUs that encode, from engines that report them. */
  codecs?: import("@remote/engine-client").EncoderReport;
  /** The host changes a running stream's bitrate, frame rate and picture size, so the viewer adapts without reconnecting. */
  liveTune?: boolean;
  /** The host's virtual display, when the owner may switch it (owner only). Modes are `WIDTHxHEIGHT@HZ`. `driver` is how
   * Windows has the host's driver; `restart` is whether the host restarts its failed driver if asked now. */
  /** A secure screen (a Windows permission prompt, or the lock screen) is up and remote input is paused. */
  secureDesktop?: SecureDesktop | null;
  /** The computer's helper for permission prompts and administrator windows can be reached, so Administrative sessions work. */
  adminInput?: boolean;
  virtualDisplay?: { state: "on" | "off" | "unavailable"; mode?: string; savedMode?: string; modes: string[]; screens?: import("@remote/shared/displays").Screen[]; reason?: string; error?: string;
    driver?: "ready" | "missing" | "failed" | "disabled" | "restart" };
}

export interface EncoderGpu {
  name: string;
  /** Rank among GPUs of the same name, 1 when it is the only one. */
  number: number;
  codecs: string[];
}

export interface Display {
  id: string;
  label: string;
  resolution?: string;
  /** A virtual display, as opposed to a physical monitor. */
  virtual?: boolean;
  primary?: boolean;
  /** Its place and size on the computer, as every viewer may see them. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
}

/** Someone who was given access to a device. Sent to people who manage it. */
export interface Person {
  accountId: string;
  name: string;
  username?: string;
  role: Role;
  access: Access;
  permissions?: GrantPermissions;
  grantId: string;
  /** When their access ends (ISO), or null. */
  expires?: string | null;
  status: string;
}

export interface Device {
  /** This person paired it, or received it by transfer. */
  owns?: boolean;
  /** Owns it, or is an Admin with access to it: may change it, share it and end its sessions. */
  manages?: boolean;
  /** Who owns it, when this person manages it or is the server Owner. */
  owner?: { id: string; name: string };
  /** Who else has access, sent to people who manage it. */
  people?: Person[];
  /** When a computer paired for a limited time is removed (ISO), or null. */
  expiresAt?: string | null;
  /** Remote Connect asks the person there before each connection. */
  askFirst?: boolean;
  /** Remote answers to Windows permission prompts, for its owner while it is online: off, waiting for the code, or on. */
  permissionPrompts?: "off" | "code" | "on";
  organization?: { group: string; notes: string; notify: boolean };
  access: Access;
  /** Account ceiling before Remote Connect restrictions. */
  accountAccess?: Access;
  /** What this person may do on the device: Admins everything, Users what they were given. Absent from older servers. */
  permissions?: StreamPermissions;
  /** Whether this person may open a terminal on it. */
  terminal?: boolean;
  /** Whether this person's account includes file transfer on it. Admins and the Owner always have it. */
  fileTransfer?: boolean;
  id: string;
  name: string;
  os: string;
  address: string;
  type: DeviceType;
  status: DeviceStatus;
  /** Human-readable, for example "Today, 09:12". */
  lastUsed: string;
  /** Host software and version, for example "LuminalShine 26.12.0". */
  host: string;
  pinned: boolean;
  path: "Direct" | "Relayed";
  needsApproval?: boolean;
  policy?: DevicePolicy;
  health?: Health;
  details: [label: string, value: string, tone?: "warning"][];
  activity: [text: string, when: string][];
  displays?: Display[];
  settings: DeviceSettings;
}

/** A device on this server that its Owner can't reach: enough to recognize it, remove it and end its sessions. */
export interface OtherDevice {
  id: string;
  name: string;
  type: DeviceType;
  status: DeviceStatus;
  owner: { id: string; name: string };
}

/** What one person may do on one device, as the device page and the Share dialog save it. */
export interface DevicePersonEdit {
  access: Access;
  permissions: GrantPermissions;
  expiresInMinutes?: number | null;
}

/** What the permissions panel saves in one call. Left out, a field stays as it is. */
export interface UserPermissionEdit {
  /** Only the Owner changes a role. */
  role?: "Admin" | "User";
  /** Control is "user", View only is "view". Admins have every permission on every device. */
  access?: "user" | "view";
  permissions?: GrantPermissions;
  /** The devices this person is given, of those the caller manages. */
  devices?: string[];
  /** Minutes from now until the account loses access, or null for no end. Never for the Owner. */
  expiresInMinutes?: number | null;
}

/** Exactly one account is the Owner. A role never gives access to a device: pairing it or being given it does. */
export type Role = "Owner" | "Admin" | "User";

/** Remote desktop access, independent of dashboard ownership. */
export type Access = "full" | "user" | "view";

export type GrantPermissions = Partial<Pick<StreamPermissions, "clipboard" | "files" | "elevated">> & { terminal?: boolean };

export interface DevicePolicy {
  requireApproval: boolean;
  privacy: Required<Pick<StreamPermissions, "clipboard" | "files" | "elevated">> & Pick<StreamPermissions, "audio">;
}

export interface StreamPermissions {
  input: boolean;
  elevated: boolean;
  displays: boolean;
  clipboard: boolean;
  files: boolean;
  audio: boolean;
}

export interface Session {
  username?: string;
  /** Whether the signed-in person may end this session. The server decides again when they try. */
  canDisconnect?: boolean;
  id: string;
  deviceId: string;
  userId?: string;
  user: string;
  initials: string;
  role: Role;
  client: string;
  ip: string;
  minutes: number;
  since: string;
  access: Access;
  pending?: boolean;
  /** Waiting for the person at the computer to allow it (Ask me before each connection), not an administrator. */
  waitingForComputer?: boolean;
  /** The stream ended because the tab stayed away. The device is held for this person until it is released. */
  held?: boolean;
  /** Whether this participant controls the shared stream or watches it. */
  seat?: "control" | "view";
}

export interface Grant {
  id: string;
  deviceId: string;
  device?: string;
  access: Access;
  expires?: string;
  hours?: number;
  inviteUntil?: string;
  pendingApproval?: boolean;
  status: string;
  permissions?: GrantPermissions;
}

export interface User {
  accountId?: string;
  primaryOwner?: boolean;
  canChangeRole?: boolean;
  id: string;
  name: string;
  initials: string;
  username?: string;
  role: Role;
  /** Absent for the owner and for accounts made before invitations carried access. */
  access?: Access;
  /** Human-readable end of this grant's access, for example "In 3 days". */
  expires?: string;
  /** When this account loses access, as an ISO time. Null or absent: it doesn't. The Owner never has one. */
  expiresAt?: string | null;
  /** Hours the access will last from approval, for a person who hasn't been approved yet. */
  pendingHours?: number;
  /** Devices this account paired or received, as far as this viewer may know them. */
  owns?: { id: string; name: string; type: DeviceType }[];
  /** Devices that deleting this account would unpair. */
  unpairs?: { id: string; name: string; type: DeviceType }[];
  /** Whether this viewer has something of theirs to approve now. */
  canApprove?: boolean;
  methods?: string;
  /** ISO time of the last sign-in, when known. */
  lastActive?: string;
  you?: boolean;
  status?: string;
  grants?: Grant[];
  pendingApproval?: boolean;
  device?: string;
  inviteUntil?: string;
  hours?: number;
}

/** The signed-in user. */
export interface Me {
  primaryOwner?: boolean;
  pendingApproval?: boolean;
  id: string;
  name: string;
  initials: string;
  username: string;
  role: Role;
  /** When this account loses access, as an ISO time. Null: it doesn't. */
  expiresAt?: string | null;
  /** For example "Last changed Sep 14". */
  passwordDetail?: string;
}

export interface AuditEvent {
  id: string;
  time: string;
  user: string;
  tag: "Invite" | "Session" | "Device" | "Pairing" | "Sign-in" | "Settings" | "User" | "History" | "Power" | "Files";
  text: string;
  target: string;
  ip: string;
  /** Security covers sign-ins, pairing, access changes and history deletions. */
  kind: "activity" | "security";
}

export interface HistoryEntry {
  id: string;
  device: string;
  user: string;
  started: string;
  duration: string;
  client: string;
  ended: string;
  result: string;
  /** The mode the session ran with. Empty for sessions recorded before it was kept. */
  access: Access | "";
}

export interface Passkey {
  id: string;
  name: string;
  /** "key" is a security key; the rest are passkeys. */
  kind: "pc" | "phone" | "manager" | "key";
  added: string;
  lastUsed: string;
}

export interface Service {
  id: string;
  name: string;
  detail: string;
  status: "running" | "stopped" | "error";
  version: string;
  uptime: string;
  /** What restarting it interrupts, shown in the confirm. */
  restartWarning: string;
}

export type { Release, ReleaseCheck } from "@remote/shared/releases";

/**
 * An invitation link nobody has used yet, as Users lists it. The Owner sees every one, an Admin only their own. The link
 * and PIN are never part of it: copying one asks the server, after a recent confirmation.
 */
export interface OutgoingInvitation {
  id: string;
  role: "Admin" | "User";
  createdBy: { id: string; name: string; you: boolean };
  createdAt?: string;
  expiresAt: string;
  devices: string[];
  /** Wrong PINs so far. */
  pinTries: number;
  /** False for invitations made before links and PINs were kept: they can still be used, but not copied again. */
  copyable: boolean;
}

export interface UpdateInfo {
  serviceId: string;
  name: string;
  current: string;
  available: string;
  releaseNotesUrl?: string;
}

/** Live numbers for an open stream, pushed by the stream client. */
export interface StreamStats {
  connection?: string;
  latencyMs?: number;
  bitrate?: string;
  fps?: number;
  droppedFrames?: string;
  resolution?: string;
  codec?: string;
  decoder?: string;
}

export type ConnectPhase = "approval" | "connecting";

// ---------- settings ----------
// Every setting uses the key and the default of the Moonlight Web engine (linckosz/moonlight-web,
// main), as a flat object per scope. docs/settings.md lists each key, its scope and what is
// supported. The labels, options and limits that draw the controls live in settings.ts.

export type SettingValue = string | number | boolean;
export type PersonalSettings = SessionSettings & {
  check_updates: boolean;
  fullscreen_on_start: boolean;
  theme: "dark" | "light" | "system";
};


/**
 * Global scope: the server's `server.json`, owner only. Saved with `backend.saveServer`.
 */
export const defaultGlobalSettings = {
  // Server
  instance_name: "",
  session_idle_timeout_minutes: 30,
  // A tab that stays in the background gets a lighter stream, then a paused one, then lets the device go (stream-focus.ts).
  focus_throttle_after_seconds: 15,
  focus_pause_after_seconds: 60,
  focus_release_after_minutes: 5,
  max_allowed_frame_rate: 0,
  max_allowed_bitrate: 0,
  max_allowed_stream_resolution: "0x0",
  native_host_enabled: true,
  // Remote's own key: not part of the engine.
  check_updates: true,
  /** Minutes a confirmation stays valid for sensitive actions. 0 asks every time. */
  reverify_minutes: 5,
};

export type GlobalSettings = typeof defaultGlobalSettings;
/** What `backend.saveServer` receives. */
export type ServerSettings = GlobalSettings;
export const defaultServerSettings = defaultGlobalSettings;

/**
 * Device scope: how the host machine is captured and what happens on it. Kept per device and saved
 * with `backend.saveDeviceSettings`.
 */
export const defaultDeviceSettings = {
  native_video_pipeline: "auto",
  encoder_gpu: "auto",
  native_tuning: "",
  displayId: -1,
  intra_refresh: false,
  governor_floor_percent: 20,
  /** Lower the stream while the viewer's tab is in the background, pause it, then release the device. */
  focus_throttle: true,
  video_codec: "auto",
  hdr_enabled: true,
  chroma_444_enabled: true,
  mute_host_audio: false,
  audio_source: "all",
};

export type DeviceSettings = typeof defaultDeviceSettings;

/** Session scope: this browser's choices for one device, kept in localStorage. */
export const defaultSessionSettings = {
  stream_preset: "balanced",
  stream_resolution: "device",
  video_enhancement_algo: "auto",
  stream_bitrate_preset: "balanced",
  stream_aspect: "auto",
  stream_height: 1080,
  stream_custom_width: 1920,
  stream_custom_height: 1080,
  stream_fps: 0,
  stream_bitrate: 20000,
  stream_bitrate_auto: true,
  // Remote's own keys, not the engine's: adaptation, its delay budget, scaling and local playback.
  stream_adaptive: true,
  stream_latency: "auto",
  stream_scale: "fit",
  playback_volume: 100,
  playback_muted: false,
  video_enhancement: "on",
  tearing_enabled: true,
  show_performance_stats: false,
  hide_fs_handle: false,
  mouse_sensitivity: 1,
  invert_wheel: false,
  cmd_ctrl_swap: false,
  fullscreen_all_keys: false,
  power_save: false,
};

export type SessionSettings = typeof defaultSessionSettings;

/** Keep only the known keys of a stored object, with the right type, filling gaps from `defaults`. */
export function normalizeSettings<T extends Record<string, SettingValue>>(defaults: T, raw: unknown): T {
  const out: Record<string, SettingValue> = { ...defaults };
  // Stream settings saved before presets were priorities are brought forward first (stream-policy.ts).
  if (raw && typeof raw === "object")
    for (const [k, v] of Object.entries(migrateStreamSettings(raw as Record<string, unknown>))) if (Object.hasOwn(defaults, k) && typeof v === typeof defaults[k]) out[k] = v as SettingValue;
  return out as T;
}

/** Which ways of signing in exist, as the signed-out sign-in page needs to know. */
export interface SignInMethods {
  passkey: boolean;
  /** Security keys, signed in with separately from passkeys. */
  key: boolean;
  password: boolean;
  /** False where the server knows passkeys cannot work: its own certificate, or a numeric address. */
  passkeysWork?: boolean;
}

/** What Account > Authentication shows besides the passkey list. Dates are ISO strings. */
export interface AuthSettings {
  password: { changedAt: string } | null;
  totp: { enabledAt: string } | null;
}
