import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { allowedInput, ENGINE_STATS_MAX, type EngineMode, readDecoders, readEngineStats, streamConfig, STREAM_RESTART_CLOSE } from "@remote/engine-client";
import { config } from "./config.ts";
import { localhostOrigin } from "./server-config.ts";
import { unusedAddress } from "./unused-address.ts";
import { checkSameOrigin, closeReason, cookies, HttpError, jsonBody, send, text, type Routes } from "./http.ts";
import { BRIDGE_PROTOCOL } from "@remote/shared/releases";
import { administrator, active, approved, authStamp, hashToken, identity, isAdministrator, load, memberAccount, memberLabel, ownerUserId, pendingApproval, requireStepUp, reverifyMinutes, roleOf, accessEnd, update, type Access, type AuthData, type PairedDevice, type Grant } from "./store.ts";
import { grantFor, grantPermissions, held, isAccess, lower, managersOf, manages, mayEnd, owns, rank, standing, type Standing } from "./access.ts";
import { accessLapsed, deviceRevocationKey, expireAccess, removeDevice } from "./lifecycle.ts";
import { selfView } from "./auth.ts";
import { mayManage } from "./accounts.ts";
import { checkedSettings, preferences, viewerSettings } from "./settings.ts";
import { activity, beginStream, clientAddress, clientName, continueStream, finishStream, recoverStreams, records, recordEmergencyLock, type RecordsView } from "./activity.ts";
import { approvalRoutes, mayApprove, syncApprovals, waitingAccounts } from "./invites.ts";
import { viewDisplays } from "@remote/shared/displays";
import { Close, connectedHost, hosts, type Host } from "./host-state.ts";
import { connectHost, HEARTBEAT_MS, hostRtt, probeHost } from "./host-link.ts";
import { canEdit, isPortraitDisplay, readSecure, type Health, type HostLevel, type SecureDesktop, type System } from "./host-health.ts";
import { closeRelay, openRelay, transferBacklog, viewerTransfer, VIEWER_MAX_PAYLOAD } from "./transfer.ts";
import { revalidateTerminals, terminalServer, terminalUpgrade } from "./terminal.ts";
import { filesDenied, filesServer, filesUpgrade, revalidateFiles } from "./files.ts";
import { backgroundTune, focusStage, focusTimings, fullTune, HELD_REASON, Holds, readTune, sameTune, type Tune, type TuneCeiling } from "../src/lib/stream-focus.ts";
import { adminsAddDevices, enrollUpgrade, mayAddDevices, pairingRoutes, removeAfterLabel, REMOVE_AFTER, type RemoveAfter } from "./pairing.ts";
import { notify, pending, resolve } from "./notifications.ts";
import { presence, sweepPresence } from "./presence.ts";
import { keyframeRequests, viewerDelivery } from "./viewer-delivery.ts";
import { blocks, mayTakeIdleSeat, type Media, type Seat } from "./sessions.ts";
import { accessUntil, capabilities, devicePermissionRoutes, fullAccess, managesDevice, maxAccess, mayTerminal, permissionsFor, permitsLine, policy, type Capabilities } from "./permissions.ts";
import { testValue } from "./testing.ts";
import { readCode, uacEnroll, uacLink, uacRemoved, uacState, type Outcome, type Prompt } from "./uac.ts";

/** `access` is this session's mode: the one the viewer chose, lowered to their maximum. `pending` holds a stream waiting for the owner. */
type Viewer = { delivery: ReturnType<typeof viewerDelivery>; /** What the person at the computer allowed when it asks before each connection. */ consent?: { clipboard: boolean; elevated: boolean }; /** Whether they have Administrative access to the device (the host is told). */ admin: boolean; /** Whether they manage the device: they need no approval, and may read statistics and switch the virtual display. */ manager: boolean; user: string; /** The viewer's permanent account id, fixed at connect so a later revocation can't change it. */ person: string; /** Whether they own the device: their place is held for as long as their tab stays away. */ primary: boolean; device: string; /** The server's journal key (Owner.id), not an account. */ owner: string; lastSwitch?: number; /** When this viewer last asked to switch the virtual display. */ lastVirtual?: number; /** When this viewer last asked for engine statistics. */ lastStats?: number; socket: WebSocket; token: string; deviceId: string; access: Access; id: string; prefix: Buffer; started: number; lastInput: number; until: number; client: string; ip: string;
  /** When the account file and permissions were last checked for this stream (permitted). */
  checked?: { stamp: string; at: number };
  inputGraceUntil?: number; grantId?: string; approved?: Access; caps: Capabilities; pending?: { codec: string; options: string; displayId: unknown; expires: number; /** Waiting for the person at the computer, not an administrator. */ local?: true };
  /** The mode the host's engine runs in: the session's, but never full without the elevated permission, so hosts that ignore permissions still cannot be elevated. */
  engine: EngineMode;
  /** What the stream started with, from its settings line: a runtime `tune` never goes above it. */
  ceiling: TuneCeiling;
  /** The quality the viewer last asked for, the host's last `tune`, and when the viewer last asked. */
  tune?: Tune; sentTune?: Tune; lastTune?: number;
  /** When the tab left the front, and whether the stream is lowered for it now. */
  away?: number; throttled?: boolean;
  /** When a stream ended for the tab being away is no longer held. */
  holdUntil?: number;
  /** A View only participant of someone else's stream (sessions.ts): it gets the stream's records and sends no input. */
  watcher?: true;
  /** The codec the host stream runs, set when it starts: joiners decode the same stream. */
  codec?: string;
  /** The session this stream carries on after a restart to apply stream settings (see restarts). */
  carriesOn?: Restart };
/**
 * `viewer` holds the host stream: its id and prefix name the engine's stream, and it controls unless its mode is View.
 * `watchers` are View only participants sharing that stream. `media` is what a joiner is told about the picture, and
 * `restrict` is set while the controller keeps more viewers out (sessions.ts blocks).
 */
export type StreamHost = { identity?: DeviceIdentity; viewer?: Viewer; watchers: Viewer[]; media?: Media; requestKeyframe: () => void; restrict?: { standing: Standing; person: string };
  /** No input for the helper until then: the person at the computer just answered whether a connection may start. */
  quietUntil?: number };
const participantsOf = (host: Host) => host.viewer ? [host.viewer, ...host.watchers] : [...host.watchers];
/** Whether `v` is still one of the host's participants (the holder or a watcher). */
const live = (host: Host, v: Viewer) => host.viewer === v || host.watchers.includes(v);
function findSession(id: string | undefined) {
  for (const host of hosts.values()) for (const v of participantsOf(host)) if (v.id === id) return { host, v };
  return undefined;
}
/** The access levels as people see them. */
const LEVEL: Record<Access, string> = { full: "Administrative", user: "Control", view: "View only" };
const seatOf = (host: Host, v: Viewer): Seat => v === host.viewer && v.access !== "view" ? "control" : "view";
/** A watcher never gets input, display changes, clipboard or files: those belong to the controller. */
function watcherCaps(caps: Capabilities): Capabilities {
  return { ...caps, input: false, elevated: false, displays: false, clipboard: false, files: false };
}

const systems = new Map<string, System>(); // by device id
const denied = () => new HttpError(403, "You don't have access to this device.");
const session = (req: IncomingMessage) => cookies(req)[config.sessionCookie];
const DEVICE_TYPES = ["desktop", "laptop", "server", "mini-pc", "monitor", "tv", "console", "tablet", "phone", "vm"];
/** Lets the tests of other features run Administrative sessions without a helper. */
const withoutHelper = () => testValue("ADMIN_INPUT") === "1";
const CONSENT_QUIET_MS = 500;
/** How long the person at the computer has to answer before a connection is refused. Remote Connect gives up first. */
const CONSENT_MS = Number(testValue("CONSENT_MS")) || 65_000;

export { clientAddress };

/** The highest mode this browser session may stream in on the device now. A session's own mode may be lower. */
export const accessFor = (d: AuthData, token: string | undefined, id: string) => maxAccess(d, token, id);
const streamUntil = (d: AuthData, token: string, id: string, access: Access) =>
  Math.min(d.sessions[hashToken(token)]?.expiresAt ?? 0, accessUntil(d, token, id, access), d.devices.find(x => x.id === id)?.expiresAt ?? Infinity);

/** The mode the computer allows now: its own limits, and Administrative only while Remote Connect runs as administrator there. */
function localMode(mode: Access, health?: Health): Access {
  if (!health) return mode;
  const local = health.localAllow;
  return local && !local.input ? "view" : !health.adminInput || (local && !local.elevated) ? lower(mode, "user") : mode;
}

/** The engine mode of a stream: Full only for Admin Control with elevated keys. Control with the permission runs "elevated", which keeps the host's cover and input filter. */
function engineMode(access: Access, caps: Capabilities): EngineMode {
  if (access === "view") return "view";
  if (!caps.elevated) return access === "full" ? "user" : access;
  return access === "full" ? "full" : "elevated";
}

function sessionCaps(d: AuthData, token: string, id: string, mode: Access, participant?: Viewer) {
  const health = hosts.get(id)?.health;
  const local = health?.localAllow;
  const caps = capabilities(d, token, id, localMode(mode, health));
  if (health && !health.restrictedFiles && !fullAccess(d, token, id)) caps.files = false;
  if (local) {
    caps.displays &&= local.displays;
    caps.audio &&= local.audio;
    // The computer's own input switch limits every session to viewing; that never includes files, whatever the grant.
    caps.files &&= local.input;
    caps.elevated &&= local.elevated && local.input;
  }
  // A computer that asks first: clipboard and elevated keys only as its person allowed for this connection.
  if (health?.askFirst) {
    const consent = participant ? participant.consent : hosts.get(id)?.viewer?.consent;
    caps.clipboard &&= consent?.clipboard === true;
    caps.elevated &&= consent?.elevated === true;
  }
  return participant?.watcher ? watcherCaps(caps) : caps;
}

const APPROVAL_MS = Number(testValue("APPROVAL_MS")) || 120_000;
const DENIAL_COOLDOWN_MS = Number(testValue("DENIAL_MS")) || 60_000;
/** When each person may next ask to stream a device after the owner denied them, by person and device. */
const denials = new Map<string, number>();
const RESUME_MS = 300_000;
/**
 * Streams interrupted by a connection drop or restart, by session and device. A reconnect within five minutes keeps
 * the owner's approval and the time it had already been idle: an interruption is neither activity nor inactivity.
 */
const resumable = new Map<string, { approved?: Access; grantId?: string; idleFor: number; until: number; restart?: Restart }>();
const resumeKey = (token: string, deviceId: string) => hashToken(token) + ":" + deviceId;
const RESTART_MS = Number(testValue("RESTART_MS")) || 15_000;
/**
 * A stream stopped only to start again with other settings. It is the same session: nobody is told it ended or began,
 * and its history record goes on. When the viewer isn't back in time, `timer` says they left.
 */
type Restart = { id: string; started: number; timer: ReturnType<typeof setTimeout> };
/** The viewer's stream restarts: it counts as ended from now unless they are back within RESTART_MS. */
function awaitRestart(host: Host, viewer: Viewer) {
  finishStream(viewer.id, "Viewer disconnected");
  const entry = resumable.get(resumeKey(viewer.token, viewer.deviceId));
  if (!entry) return;
  const restart: Restart = { id: viewer.id, started: viewer.started, timer: setTimeout(() => {
    if (entry.restart === restart) delete entry.restart;
    activity(viewer.owner, viewer.user, "Session", "Viewer disconnected", viewer.device, viewer.deviceId, viewer.ip);
    announce(host, `${viewer.user} left`);
  }, RESTART_MS) };
  restart.timer.unref();
  entry.restart = restart;
}
/** Records that a stream runs. Returns whether it carries on a session that only restarted. */
function recordStream(viewer: Viewer) {
  const { carriesOn } = viewer;
  delete viewer.carriesOn;
  if (carriesOn) {
    clearTimeout(carriesOn.timer);
    viewer.started = carriesOn.started;
    if (continueStream(carriesOn.id, viewer.id, viewer.access)) return true;
  }
  beginStream(viewer.owner, viewer.id, viewer.person, viewer.user, viewer.device, viewer.started, viewer.client, viewer.access, viewer.deviceId);
  return !!carriesOn;
}
/**
 * Devices held for the person whose live stream ended because their tab stayed in the background (stream-focus.ts).
 * Nobody else may stream a held device, and the person comes back to the same slot, until the hold ends: the
 * release time the owner set, or never for the device's owner. A manager who may end it can still take over, naming the session.
 */
export const holds = new Holds();
/** The stream each hold kept, for the sessions list. Dropped once the hold ends. */
const heldViewers = new Map<string, Viewer>();

const closeText = (code: number, reason: string) => closeReason(reason === "Settings are open on this computer" || reason === "Ended by administrator" ? reason : code === Close.hostOffline ? "Host offline"
  : code === Close.accessChanged ? "Access changed" : code === Close.away ? "Paused while away" : code === Close.rejoin ? reason : "Session ended");

/** Keeps a resumable entry for a participant whose stream was interrupted, not ended (see resumable). */
function keepResumable(viewer: Viewer, code: number, reason: string, now: number) {
  for (const [key, entry] of resumable) if (entry.until <= now) resumable.delete(key);
  if ((code === Close.hostOffline || code === Close.accessChanged || code === Close.away || code === Close.rejoin || code === STREAM_RESTART_CLOSE || reason === "Viewer connection lost"))
    resumable.set(resumeKey(viewer.token, viewer.deviceId), { approved: viewer.approved, grantId: viewer.grantId, idleFor: now - viewer.lastInput,
      until: code === Close.away && viewer.holdUntil ? Math.max(viewer.holdUntil, now + RESUME_MS) : now + RESUME_MS });
  else resumable.delete(resumeKey(viewer.token, viewer.deviceId));
}

/** Ends one participant: the holder's whole stream (stop), or one watcher, which leaves the stream running for the rest. */
function stop(host: Host, code: number = Close.ended, reason = code === Close.hostOffline ? "Host disconnected" : "Viewer disconnected", which = host.viewer) {
  if (!which) return;
  if (which !== host.viewer) return leave(host, which, code, reason);
  const viewer = which;
  endApproval(viewer, code);
  endAssistance(viewer, "expired");
  delete host.viewer;
  // The helper lets go of everything this session held.
  uacLink(viewer.deviceId)?.tick();
  delete host.media;
  delete host.restrict;
  closeRelay(viewer);
  const now = Date.now();
  // Everyone watching this stream connects again: a viewer of a host that went offline, anyone else to the next stream.
  const watcherCode = code === Close.hostOffline ? Close.hostOffline : reason === "Settings are open on this computer" ? Close.ended : Close.rejoin;
  const restarts = code === STREAM_RESTART_CLOSE && !viewer.pending;
  for (const w of [...host.watchers]) leave(host, w, watcherCode, restarts ? `${viewer.user} changed the stream settings` : watcherCode === Close.rejoin ? `${viewer.user} left the session` : reason, true, restarts);
  keepResumable(viewer, code, reason, now);
  if (code === Close.away && viewer.holdUntil)
    {
    holds.hold({ deviceId: viewer.deviceId, person: viewer.person, sessionId: viewer.id, until: viewer.holdUntil, owner: viewer.owner, user: viewer.user, device: viewer.device, ip: viewer.ip });
    heldViewers.set(viewer.id, viewer);
  }
  if (restarts) awaitRestart(host, viewer);
  else if (!viewer.pending?.local) {
    finishStream(viewer.id, reason);
    activity(viewer.owner, viewer.user, "Session", reason, viewer.device, viewer.deviceId, viewer.ip);
  } else if (viewer.pending.local) {
    activity(viewer.owner, viewer.user, "Session", code === Close.denied ? "Refused on the computer" : reason, viewer.device, viewer.deviceId, viewer.ip);
  }
  viewer.socket.close(code, closeText(code, reason));
  // A request the computer is asking about is withdrawn there too.
  if ((!viewer.pending || viewer.pending.local) && host.socket.readyState === WebSocket.OPEN)
    host.socket.send(JSON.stringify({ op: "stop", id: viewer.id, restart: restarts || undefined }));
  if (!viewer.pending && !restarts) announce(host, `${viewer.user} ${code === Close.rejoin ? "handed over control" : "left"}`);
}

/** A request still waiting for an administrator ends with its connection: denied, or expired for everyone it was shown to. */
function endApproval(viewer: Viewer, code: number) {
  if (viewer.pending && !viewer.pending.local) resolve("approval:" + viewer.id, code === Close.denied ? "denied" : "expired");
}

/** Help asked for during a session, by session id, until its time is up. */
const assistance = new Map<string, ReturnType<typeof setTimeout>>();
const ASSISTANCE_MS = 2 * 60_000;
function endAssistance(viewer: Viewer, state: "completed" | "expired") {
  clearTimeout(assistance.get(viewer.id));
  assistance.delete(viewer.id);
  resolve("assistance:" + viewer.id, state);
}

/**
 * The computer shows a Windows screen that takes no remote input, or it went away. Everyone in the session is told, and
 * help asked for is no longer needed once it is gone: whoever was at the computer answered it.
 */
function setSecure(host: Host, deviceId: string, name: string, reason: SecureDesktop | null) {
  const was = host.health?.secureDesktop ?? null;
  if (!host.health || reason === was) return;
  host.health.secureDesktop = reason;
  showSecure(host, deviceId);
  const viewer = host.viewer;
  if (!reason && viewer) endAssistance(viewer, "completed");
  // An Administrative session goes on through a prompt. The prompt itself is in the journal.
  if (viewer && administrative(viewer) && promptsWork(deviceId) && (reason ?? was) === "uac") return;
  // Nor does the lock screen stop one that may use it (lockChanged).
  if (viewer && !lockNeeds(host, viewer) && (reason ?? was) === "locked") {
    if (!reason) activity(viewer.owner, "Remote", "Session", "The computer was unlocked during a session", name, deviceId);
    return;
  }
  if (viewer && !viewer.pending) activity(viewer.owner, "Remote", "Session", reason === "uac" ? "Remote input paused by a Windows permission prompt" : reason === "locked" ? "Remote input paused by the lock screen"
    : reason ? "Remote input paused by a secure Windows screen" : "Remote input resumed", name, deviceId);
}

/** Whether this session may use what the helper offers: prompts and elevated windows. Withdrawn elevated keys withdraw it too. */
const administrative = (v: Viewer) => v.access === "full" && !v.watcher && v.caps.input && v.caps.elevated;
const promptsWork = (deviceId: string) => uacLink(deviceId)?.ready === true;
/** Input the helper takes, rather than the engine. */
const HELPER_LINE = /^(move|relative|down|up|press|release|wheel) /;

/** Tells these participants about the prompt that is open: all of it in an Administrative session, only that it waits in others. */
function showPrompt(deviceId: string, to = hosts.has(deviceId) ? participantsOf(hosts.get(deviceId)!) : []) {
  const prompt = uacLink(deviceId)?.prompt;
  for (const v of to) {
    if (v.pending || v.socket.readyState !== WebSocket.OPEN) continue;
    const uacPrompt = !prompt ? null : administrative(v)
      ? { id: prompt.id, kind: prompt.kind, version: prompt.version, expires: prompt.expires } : { kind: prompt.kind };
    v.socket.send(JSON.stringify({ uacPrompt }));
  }
}

/** What is missing before this session could use the lock screen, for the page to say. Null when nothing is. */
function lockNeeds(host: Host, v: Viewer): "helper" | "update" | "setting" | "access" | "control" | null {
  const link = uacLink(v.deviceId);
  // First, because such a Remote Connect can't keep a session waiting while it is locked either.
  if (host.health?.lockScreen === undefined) return "update";
  if (!link?.ready) return "helper";
  if (!link.lockAllowed) return "setting";
  return v.watcher ? "control" : administrative(v) ? null : "access";
}

/** Tells these participants which Windows screen is up, whether prompts can be answered, and what the lock screen needs. */
function showSecure(host: Host, deviceId: string, to = participantsOf(host)) {
  const secureDesktop = host.health?.secureDesktop ?? null;
  for (const v of to) if (!v.pending && v.socket.readyState === WebSocket.OPEN)
    v.socket.send(JSON.stringify({ secureDesktop, permissionPrompts: promptsWork(deviceId), lockNeeds: secureDesktop === "locked" ? lockNeeds(host, v) : null }));
}

/** Tells these participants about the lock screen. Only the Administrative session in control hears more than nothing. */
function showLock(deviceId: string, to = hosts.has(deviceId) ? participantsOf(hosts.get(deviceId)!) : []) {
  const lock = uacLink(deviceId)?.lock;
  for (const v of to) if (!v.pending && v.socket.readyState === WebSocket.OPEN)
    v.socket.send(JSON.stringify({ lockScreen: lock && administrative(v) ? { id: lock.id, version: lock.version } : null }));
}

/** This participant's access changed: at once, and with it what they may see of a prompt or a locked computer, and whether the helper takes their input. */
function accessChanged(host: Host, v: Viewer) {
  const link = uacLink(v.deviceId);
  link?.tick();
  showPrompt(v.deviceId, [v]);
  if (host.health?.secureDesktop === "locked") showSecure(host, v.deviceId, [v]);
  if (link?.lock) showLock(v.deviceId, [v]);
}

/** The lock screen appeared, changed or went away, or this computer allows it now or no longer. */
function lockChanged(deviceId: string, name: string, isNew: boolean) {
  const host = hosts.get(deviceId), viewer = host?.viewer;
  if (!host) return;
  showLock(deviceId);
  if (uacLink(deviceId)?.lock) {
    if (isNew && viewer) activity(viewer.owner, viewer.user, "Session", "Opened the lock screen", name, deviceId, viewer.ip);
  } else if (host.health?.secureDesktop === "locked") showSecure(host, deviceId);
}

const promptKey = (id: string) => "uac:" + id;
/** A prompt opened on the device or changed. Its owner is asked, and it is journaled once. */
function promptOpened(deviceId: string, name: string, prompt: Prompt, isNew: boolean) {
  const d = load();
  if (isNew && d.owner) activity(d.owner.id, "Remote", "Device", prompt.kind === "consent" ? "Windows asked for permission" : "Windows asked for permission in a way only an Administrative session can answer", name, deviceId);
  const kind = prompt.kind === "consent" ? "approval" : "assistance";
  // A new picture is no news. One that can't be approved any more is.
  const known = (!isNew || pending(promptKey(prompt.id))) && promptKinds.get(deviceId) === kind;
  promptKinds.set(deviceId, kind);
  if (!known) notify([deviceOwner(d, deviceId)], { kind, key: promptKey(prompt.id), ref: prompt.id, deviceId, state: "pending", title: `Windows asks for permission on ${name}`,
    body: kind === "approval" ? "A program wants to make changes to this device." : "This prompt needs a password or can't be read. Answer it in an Administrative session." });
  showPrompt(deviceId);
}
/** What the owner was last asked for, by device. */
const promptKinds = new Map<string, "approval" | "assistance">();
function promptClosed(deviceId: string, name: string, prompt: Prompt, outcome: Outcome) {
  // An answer from the dashboard is journaled with who gave it (POST /api/devices/:id/prompt).
  const by = answering.get(prompt.id);
  resolve(promptKey(prompt.id), outcome === "yes" ? "completed" : outcome === "no" ? "denied" : outcome === "gone" ? "completed" : "expired", outcome === "yes" || outcome === "no" ? by : undefined);
  const owner = load().owner?.id;
  if (owner && outcome !== "lost" && !(by && (outcome === "yes" || outcome === "no")))
    activity(owner, "Remote", "Device", outcome === "expired" ? "Windows permission prompt not answered in time" : "Windows permission prompt closed", name, deviceId);
  showPrompt(deviceId);
}
/** Who answers a prompt right now, by prompt. */
const answering = new Map<string, string>();

/** The account that owns a device. */
const deviceOwner = (d: AuthData, deviceId: string) => d.devices.find(x => x.id === deviceId)?.ownerId ?? "";

/**
 * One watcher leaves; the stream goes on for the others. `quiet` when the whole stream ends, which announces once.
 * `restarts` when it only starts again with other settings.
 */
function leave(host: Host, viewer: Viewer, code: number, reason: string, quiet = false, restarts = false) {
  if (!host.watchers.includes(viewer)) return;
  host.watchers = host.watchers.filter(w => w !== viewer);
  endApproval(viewer, code);
  const now = Date.now();
  keepResumable(viewer, code, reason, now);
  if (restarts && !viewer.pending) awaitRestart(host, viewer);
  else if (!viewer.pending) {
    finishStream(viewer.id, reason);
    activity(viewer.owner, viewer.user, "Session", reason, viewer.device, viewer.deviceId, viewer.ip);
  } else if (viewer.pending.local) {
    activity(viewer.owner, viewer.user, "Session", code === Close.denied ? "Refused on the computer" : reason, viewer.device, viewer.deviceId, viewer.ip);
  }
  viewer.socket.close(code, closeText(code, reason));
  // A consent prompt still showing for them is withdrawn. Remote Connect learns of the rest from the participants list.
  if (viewer.pending?.local && host.socket.readyState === WebSocket.OPEN) host.socket.send(JSON.stringify({ op: "stop", id: viewer.id }));
  if (!quiet && !viewer.pending) announce(host, `${viewer.user} left`);
}

/**
 * Tells every participant and the host who is in the session now: who controls and who watches, whether the
 * controller keeps more viewers out, and what just changed. `ends` marks those the reader may disconnect. The person the change is `about` isn't told of it. Remote Connect shows the
 * list in its window and tray.
 */
function announce(host: Host, event?: string, about?: Viewer) {
  const here = participantsOf(host).filter(v => !v.pending);
  const restricted = !!host.restrict;
  // Without readable accounts the list still goes out, only without who may disconnect whom.
  let d: AuthData | undefined;
  try { d = load(); } catch {}
  for (const v of participantsOf(host)) {
    if (v.pending || v.socket.readyState !== WebSocket.OPEN) continue;
    v.socket.send(JSON.stringify({ participants: here.map(p => ({ id: p.id, name: p.user, seat: seatOf(host, p),
      you: p === v || undefined, ends: !!d && p !== v && mayEnd(d, v.person, p.person, p.deviceId) || undefined })), restricted, event: v === about ? undefined : event }));
  }
  tellHost(host, event);
}

/** What someone can do in the session right now, after the grant, the computer's own limits and any consent. */
const accessNow = (host: Host, v: Viewer): HostLevel =>
  seatOf(host, v) === "view" || !v.caps.input ? "view" : administrative(v) ? "administrative" : "control";

/** The host's copy of the list, which also says what access each person has. */
function tellHost(host: Host, event?: string) {
  if (host.socket.readyState !== WebSocket.OPEN) return;
  const list = participantsOf(host).filter(v => !v.pending).map(v => ({ id: v.id, name: v.user, seat: seatOf(host, v), access: accessNow(host, v) }));
  host.socket.send(JSON.stringify({ op: "participants", list, event }));
}

/** What the host should run at: the quality the viewer asked for, lowered while its tab is away. */
function applyTune(host: Host, v: Viewer) {
  if (v.pending || !host.health?.liveTune || host.socket.readyState !== WebSocket.OPEN) return;
  const wanted = v.tune ?? fullTune(v.ceiling);
  const next = v.throttled ? backgroundTune(wanted, v.ceiling) : wanted;
  if (sameTune(next, v.sentTune) || (!v.sentTune && sameTune(next, fullTune(v.ceiling)))) return;
  v.sentTune = next;
  host.socket.send(JSON.stringify({ op: "tune", id: v.id, ...next }));
}

/**
 * A tab that stays away costs the host and the network for nothing (stream-focus.ts). After the owner's first time
 * the stream is lowered, after the second it ends and is held for that person, and after the third anyone but the
 * device's owner is let go and the device is free. The clock is the viewer's own report of when its tab left the
 * front (`focus 0`), so a viewer that never reports is never lowered. The computer can turn off the lowering, and the
 * pause and release, for its own streams (health `lowerHidden`, `autoDisconnect`). Returns whether the stream ended.
 */
function focusCheck(d: AuthData, host: Host, v: Viewer, now: number) {
  const device = d.devices.find(x => x.id === v.deviceId);
  const timings = focusTimings(d.server);
  const owner = v.primary;
  // Never past the first stage while the computer keeps inactive people connected. Turned on again, the pause is still ahead.
  if (host.health?.autoDisconnect === false && v.away !== undefined) v.away = Math.max(v.away, now - timings.throttleMs);
  const stage = device?.settings.focus_throttle === false || v.away === undefined ? "active" : focusStage(now - v.away, timings, owner);
  if (stage === "released") {
    stop(host, Close.ended, "Released after being away");
    return true;
  }
  if (stage === "paused") {
    // The owner's hold lasts as long as their session; anyone else's ends when the owner's release time has passed.
    v.holdUntil = owner ? v.until : v.away! + timings.releaseMs;
    stop(host, Close.away, "Paused while the tab was away");
    return true;
  }
  const throttled = stage === "throttled" && host.health?.lowerHidden !== false;
  if (throttled !== !!v.throttled) {
    v.throttled = throttled;
    applyTune(host, v);
    if (v.socket.readyState === WebSocket.OPEN) v.socket.send(JSON.stringify({ throttled }));
  }
  return false;
}

const sameCaps = (a: Capabilities, b: Capabilities) => (Object.keys(a) as (keyof Capabilities)[]).every(k => a[k] === b[k]);

/** Ends or adjusts one live stream against the account file: revocation, a lowered maximum, expiry, idle and approval time. */
function check(d: AuthData, host: Host, v: Viewer, idle: number) {
  const now = Date.now();
  const end = (code: number, reason: string) => stop(host, code, reason, v);
  const max = accessFor(d, v.token, v.deviceId);
  if (d.server.native_host_enabled === false) return end(Close.ended, "Hosting disabled");
  if (!max) return end(Close.ended, now >= v.until ? "Access expired" : "Access deleted or signed out");
  // The device changed hands (permissions.ts): a stream that had its owner's place, or now would, starts again.
  if (v.primary !== owns(d, v.person, v.deviceId)) return end(Close.accessChanged, "Device owner changed");
  const managed = v.manager;
  v.manager = manages(d, v.person, v.deviceId);
  // A manager needs no approval. Someone who no longer is one asks like anyone else, whatever the mode.
  if (managed && !v.manager && !v.approved && policy(d, v.deviceId).requireApproval) return end(Close.accessChanged, "Role changed");
  if (v.admin && max !== "full" && v.watcher) v.admin = false;
  if (v.admin && max !== "full") {
    if (v.pending || !host.health?.liveAccess)
      return end(Close.accessChanged, "Role changed");
    const access = lower(v.access, localMode(max, host.health));
    const caps = sessionCaps(d, v.token, v.deviceId, access, v);
    const engine = engineMode(access, caps);
    Object.assign(v, { admin: false, access, caps, engine, inputGraceUntil: now + 1500 });
    host.socket.send(JSON.stringify({ op: "access", id: v.id, admin: false, access: engine, permissions: caps }));
    tellHost(host);
    v.socket.send(JSON.stringify({ access, permissions: caps }));
    accessChanged(host, v);
  }
  // Policy changes still revoke the old mode immediately.
  if (rank(v.access) > rank(localMode(max, host.health))) return end(Close.accessChanged, "Access level lowered");
  if (v.pending) {
    if (now >= v.pending.expires) return end(v.pending.local ? Close.denied : Close.ended, "Approval timed out");
    // Do not start with a permission snapshot that changed while the owner was deciding.
    if (!sameCaps(v.caps, sessionCaps(d, v.token, v.deviceId, v.access, v))) return end(Close.ended, "Permissions changed while waiting");
    return;
  }
  v.until = streamUntil(d, v.token, v.deviceId, v.access);
  if (now >= v.until) return end(Close.ended, "Access expired");
  // Time while the computer keeps inactive people connected doesn't count, so turning it on again ends nobody at once.
  if (host.health?.autoDisconnect === false) v.lastInput = now;
  if (idle > 0 && v.access !== "view" && now - v.lastInput >= idle) return end(Close.ended, "Idle timeout");
  // A watcher's tab being away costs nothing extra: the stream runs for the controller.
  if (!v.watcher && focusCheck(d, host, v, now)) return;
  // Privacy and permission edits apply to the running stream. The viewer is told, and so is the host.
  const caps = sessionCaps(d, v.token, v.deviceId, v.access, v);
  // An engine started below full cannot use elevated keys, so they are never advertised until a reconnect.
  if (v.engine !== "full" && v.engine !== "elevated") caps.elevated = false;
  // The engine was started in full mode: losing elevated keys needs a restart in a lower one.
  if ((v.engine === "full" || v.engine === "elevated") && !caps.elevated) return end(Close.accessChanged, "Elevated controls withdrawn");
  if (!sameCaps(caps, v.caps)) {
    v.caps = caps;
    if (v.socket.readyState === WebSocket.OPEN) v.socket.send(JSON.stringify({ permissions: caps }));
    accessChanged(host, v);
    if (!v.watcher && host.socket.readyState === WebSocket.OPEN) host.socket.send(JSON.stringify({ op: "permissions", id: v.id, permissions: caps }));
    tellHost(host);
  }
}

/**
 * Removes what has ended: accounts, with the devices they own, and single grants. A live stream of theirs has already
 * ended by itself at its deadline (check).
 */
function sweepExpired() {
  try {
    if (!accessLapsed(load())) return;
    const done = update(x => ({ owner: x.owner?.id ?? "", ...expireAccess(x) }));
    for (const a of done.accounts) {
      activity(done.owner, a.name, "User", a.waiting ? "Nobody approved this account in time and it was deleted" : "Access expired and the account was deleted", a.label, "", "", a.id);
      for (const device of a.devices) {
        systems.delete(device.id);
        activity(done.owner, "Remote", "Pairing", `Device removed with ${a.name}'s account`, device.name, device.id);
      }
    }
    for (const g of done.grants) activity(done.owner, "Remote", "User", g.accepted ? `Access expired for ${g.label}` : `Request expired for ${g.label}`, g.device, g.deviceId, "", g.id);
  } catch { /* the account file is busy or unreadable: the next pass tries again */ }
}

// Runs synchronously after every request that can change access (see app.ts) and on a timer
// that covers wall-clock expiry, idle limits and edits by the reset CLI. Input never reads the file.
export function revalidate() {
  sweepExpired();
  revalidateTerminals();
  revalidateFiles();
  for (const h of holds.expired(Date.now())) activity(h.owner, h.user, "Session", "Released the device after being away", h.device, h.deviceId, h.ip);
  const kept = new Set(holds.sessionIds());
  for (const id of heldViewers.keys()) if (!kept.has(id)) heldViewers.delete(id);
  sweepTemporary();
  sweepPresence();
  try { syncApprovals(load()); } catch { /* the account file is unreadable: the next pass tries again */ }
  if (!hosts.size) return;
  try {
    const d = load();
    const idle = Number(d.server.session_idle_timeout_minutes ?? 30) * 60000;
    for (const [deviceId, host] of hosts) {
      const device = d.devices.find(dev => dev.id === deviceId);
      if (!device?.credentialHash || device.credentialHash !== host.credentialHash) {
        stop(host, Close.ended, "Device removed");
        // Without an owner the account file is missing or new: that says nothing about this device, so the
        // host is told to retry, not to forget its credential.
        if (d.owner) host.socket.close(Close.removed, "Device removed");
        else host.socket.close(1012, "Dashboard has no account");
        continue;
      }
      // Every participant is checked: the controller and each viewer keep only the access they still have.
      for (const v of participantsOf(host)) if (live(host, v)) check(d, host, v, idle);
    }
  } catch {
    for (const host of hosts.values()) stop(host, Close.ended, "Authorization unavailable");
  }
}

type DeviceIdentity = { name: string; type: string; changedAt: number };
function sendIdentity(host: Host, identity: DeviceIdentity) {
  host.identity = identity;
  if (host.socket.readyState === WebSocket.OPEN) host.socket.send(JSON.stringify({ op: "identity", ...identity }));
}

// Only the authenticated socket's own device can change. A delayed heartbeat cannot undo a later edit.
function syncIdentity(host: Host, id: string, incoming: DeviceIdentity & { synced: boolean }) {
  const { name, type, changedAt, synced } = incoming;
  if (typeof name !== "string" || !name.trim() || name.length > 60 || /[\x00-\x1f\x7f-\x9f]/.test(name) ||
      !DEVICE_TYPES.includes(type) || !Number.isSafeInteger(changedAt) || changedAt < 0 || typeof synced !== "boolean") return;
  const known = host.identity;
  if (synced && known && known.name === name && known.type === type && known.changedAt === changedAt) return;
  const device = load().devices.find(d => d.id === id && d.credentialHash === host.credentialHash);
  if (!device) return;
  const previous = device.identityChangedAt ?? 0;
  if (!synced && changedAt > previous && changedAt <= Date.now() + 60_000) {
    update(d => {
      const current = d.devices.find(item => item.id === id && item.credentialHash === host.credentialHash);
      if (!current) return;
      current.name = name.trim();
      current.type = type;
      current.identityChangedAt = changedAt;
    });
    sendIdentity(host, { name: name.trim(), type, changedAt });
  } else if (!synced || device.name !== name || device.type !== type || previous !== changedAt) {
    sendIdentity(host, { name: device.name, type: device.type, changedAt: previous });
  } else host.identity = { name, type, changedAt };
}

function register(socket: WebSocket, deviceId: string, owner: string, name: string, credentialHash: string, ip: string) {
  const host = connectHost(deviceId, socket, credentialHash, {
    uac: {
      lease: () => {
        const viewer = host.viewer;
        return !!viewer && administrative(viewer) && Date.now() >= (host.quietUntil ?? 0) && !participantsOf(host).some(v => v.pending?.local) &&
          !!permitted(host, viewer) && host.viewer === viewer && administrative(viewer) ? viewer.id : undefined;
      },
      ready: ready => {
        if (ready || !host.health) return;
        host.health.adminInput = withoutHelper();
        if (host.viewer) recheck(host, host.viewer);
      },
      prompt: (prompt, isNew) => promptOpened(deviceId, name, prompt, isNew),
      lock: isNew => lockChanged(deviceId, name, isNew),
      closed: (prompt, outcome) => promptClosed(deviceId, name, prompt, outcome),
    },
    requestKeyframe: keyframeRequests(() => {
      if (host.viewer && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "keyframe", id: host.viewer.id }));
    }),
    stop: h => stop(h, Close.hostOffline),
    presence(online) {
      activity(owner, name, "Device", online ? "Connected" : "Disconnected", name, deviceId, ip);
      presence(deviceId, online);
    },
    recheck: viewer => recheck(host, viewer),
    unpair() {
      try {
        update(d => {
          const dev = d.devices.find(x => x.id === deviceId && x.credentialHash === host.credentialHash);
          if (!dev || d.owner?.id !== owner) throw denied();
          removeDevice(d, deviceId);
        });
        systems.delete(deviceId);
        activity(owner, name, "Pairing", "Unpaired from computer", name, deviceId, ip);
        revalidate();
      } catch { socket.close(1011, "Unpair failed"); }
    },
    health(report, identity) {
      if (identity && typeof identity === "object") {
        try { syncIdentity(host, deviceId, identity as DeviceIdentity & { synced: boolean }); }
        catch { return socket.close(1011, "Could not sync device"); }
      }
      const { os, version, ...health } = report;
      if (os || version) systems.set(deviceId, { os, version });
      const { secureDesktop = null } = health;
      if (!health.permissionPrompts) uacRemoved(deviceId);
      health.adminInput &&= withoutHelper() || promptsWork(deviceId);
      host.health = { ...health, secureDesktop: host.health?.secureDesktop ?? null };
      setSecure(host, deviceId, name, secureDesktop);
      host.seen = Date.now();
      if (!health.enabled) stop(host, Close.ended, "Engine stopped");
    },
    stream(reply) {
      // The person at the computer answered "Ask me before each connection" (attach, askLocally).
      if (reply.op === "consent") {
        // Each participant's connection is asked about on its own: the controller's stream, or a viewer joining it.
        const viewer = participantsOf(host).find(v => v.id === reply.id);
        if (!viewer?.pending?.local) return;
        host.quietUntil = Date.now() + CONSENT_QUIET_MS;
        if (reply.allow !== true) return stop(host, Close.denied, "Refused on the computer", viewer);
        const d = load();
        viewer.consent = { clipboard: reply.clipboard === true, elevated: reply.elevated === true };
        check(d, host, viewer, idleLimit(d));
        if (!live(host, viewer) || !viewer.pending) return;
        viewer.caps = sessionCaps(d, viewer.token, deviceId, viewer.access, viewer);
        viewer.engine = engineMode(viewer.access, viewer.caps);
        activity(viewer.owner, viewer.user, "Session", "Allowed on the computer", viewer.device, viewer.deviceId, viewer.ip);
        if (viewer.watcher) watch(host, viewer);
        else begin(host, viewer, viewer.pending.codec, viewer.pending.options, viewer.pending.displayId);
        return;
      }
      if (reply.op === "secure-desktop") return setSecure(host, deviceId, name, readSecure(reply.reason));
      // The person at the computer disconnected a participant from Remote Connect, whatever their role: their
      // connection, and the consent it had, end now.
      if (reply.op === "participant-end") {
        const viewer = participantsOf(host).find(v => v.id === reply.id);
        if (viewer) stop(host, Close.ended, "Disconnected on the computer", viewer);
        return;
      }
      if (reply.op === "stream-refused") {
        if (host.viewer && reply.id === host.viewer.id) stop(host, Close.ended, "Settings are open on this computer");
        return;
      }
      if (reply.op === "ended" && reply.id === host.viewer?.id) stop(host, Close.ended, "Engine stopped");
    },
    frame(viewer, record) {
      // Records of the shared stream go to the controller and to every viewer whose access still stands.
      const audience = () => [viewer, ...host.watchers.filter(w => !w.pending && (Date.now() < w.until || recheck(host, w)))];
      if (record[0] === 4) {
        if (record.length !== 5) return;
        (host.media ??= {}).display = record;
        for (const v of audience()) if (v.socket.readyState === WebSocket.OPEN) v.socket.send(JSON.stringify({ displayId: record.readInt32BE(1) }));
        return;
      }
      if (record[0] === 5) {
        // Engine statistics (type 5), asked for by the stats overlay. Like a host's encoders and load, they are for the
        // device's managers: other viewers never ask, and a record that reaches one anyway goes no further.
        if (!viewer.manager || record.length > 1 + ENGINE_STATS_MAX || viewer.socket.readyState !== WebSocket.OPEN) return;
        let engineStats;
        try { engineStats = readEngineStats(JSON.parse(record.subarray(1).toString("utf8"))); } catch { /* malformed: dropped */ }
        if (engineStats) viewer.socket.send(JSON.stringify({ engineStats }));
        return;
      }
      if (record[0] === 6) {
        if (record.length !== 2 || record[1] > 2) return;
        (host.media ??= {}).color = record;
        for (const v of audience()) if (v.socket.readyState === WebSocket.OPEN)
          v.socket.send(JSON.stringify({ colorFormat: record[1] === 1 ? "hdr" : record[1] === 2 ? "444" : "sdr" }));
        return;
      }
      for (const v of audience()) {
        if (record[0] === 3 && !v.caps.audio) continue;
        v.delivery.send(record);
      }
    },
  });
  // The protocol lets the host app offer only updates this dashboard can serve.
  // localHttps: a computer paired at localhost shows the address as Remote Server does, over https when that works there.
  socket.send(JSON.stringify({ op: "paired", protocol: BRIDGE_PROTOCOL, localHttps: config.origin !== localhostOrigin("http", config.port) }));
  probeHost(socket);
}

/** Why a viewer could not join: the controller keeps more viewers out (sessions.ts blocks). */
export const NO_MORE_VIEWERS = "The person in control isn't allowing more viewers";
function attach(socket: WebSocket, token: string, deviceId: string, client: string, ip: string) {
  const timeout = setTimeout(() => socket.terminate(), 10_000);
  socket.once("close", () => clearTimeout(timeout));
  socket.once("message", (data, binary) => {
    clearTimeout(timeout);
    let d: AuthData;
    try { d = load(); } catch { return socket.close(1011, "Authorization unavailable"); }
    const device = d.devices.find(x => x.id === deviceId);
    const max = accessFor(d, token, deviceId);
    if (!max || !device || binary || d.server.native_host_enabled === false) return socket.close(Close.denied);
    const host = connectedHost(device);
    // Until the first health report the host's local lock and privacy limits are unknown, so nobody attaches.
    if (!host?.health || host.health.enabled === false) return socket.close(Close.hostOffline, "Host offline");
    const person = identity(token, d)!;
    const manager = manages(d, person.id, deviceId);
    let prefs;
    try { prefs = JSON.parse(data.toString()); } catch { return socket.close(Close.denied); }
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return socket.close(Close.denied);
    const previous = host.viewer;
    // A manager may take over a session they could end (access.ts mayEnd).
    const endable = (v: Viewer | undefined) => manager && (!v || mayEnd(d, person.id, v.person, deviceId));
    const takeover = !!previous && endable(previous) && prefs.replaceSession === previous.id;
    if (previous?.pending && !takeover && !endable(previous)) return socket.close(Close.busy, "Someone else is streaming this device");
    // The mode the viewer chose for this session, lowered to what they may use now and never raised.
    // Viewers from before the choice send none and get their maximum.
    if (prefs.access !== undefined && !isAccess(prefs.access)) return socket.close(Close.denied);
    const chosen = localMode(prefs.access === undefined ? max : lower(prefs.access, max), host.health);
    const mine = standing(d, person.id, deviceId);
    // A holder who only watches leaves the control seat free for someone of the same standing or higher who wants it and
    // has no approval to wait for. The holder connects again as a viewer.
    const idleSeat = !!previous && !previous.pending && !takeover && previous.access === "view" && chosen !== "view" &&
      mayTakeIdleSeat(standing(d, previous.person, deviceId), mine) && (manager || !policy(d, deviceId).requireApproval);
    // Anyone else who may stream this device joins the running stream, View only (sessions.ts).
    const join = !!previous && !previous.pending && !takeover && !idleSeat;
    // The controller may keep more viewers out, by standing. It never lets in anyone otherwise refused.
    if (join && host.restrict && host.restrict.person !== person.id && blocks(host.restrict.standing, mine))
      return socket.close(Close.busy, NO_MORE_VIEWERS);
    const access: Access = join ? "view" : chosen;
    const prefix = randomBytes(16);
    const id = prefix.toString("hex");
    const now = Date.now();
    // After a denial the same person waits before asking again, so requests cannot flood the owner or hold the device.
    if (policy(d, deviceId).requireApproval && !manager && (denials.get(person.id + ":" + deviceId) ?? 0) > now)
      return socket.close(Close.denied, "Request denied recently");
    // A device held for someone whose tab went away is theirs until the hold ends: only they, or a manager naming the
    // held session, may stream it meanwhile.
    if (!holds.allows(deviceId, person.id, now, { administrator: endable(heldViewers.get(holds.get(deviceId, now)?.sessionId ?? "")), replaceSession: prefs.replaceSession })) return socket.close(Close.busy, HELD_REASON);
    const held = holds.get(deviceId, now);
    if (held && held.person !== person.id) {
      holds.release(deviceId);
      activity(d.owner!.id, person.name, "Session", `Took over ${held.user}'s held session`, device.name, deviceId, ip);
    }
    const grantId = grantFor(d, person.id, deviceId)?.id;
    const prior = resumable.get(resumeKey(token, deviceId));
    const resumed = prior && prior.until > now && prior.grantId === grantId ? prior : undefined;
    const until = streamUntil(d, token, deviceId, access);
    const viewer: Viewer = { admin: max === "full", manager, grantId, prefix, user: person.name, person: person.id, primary: owns(d, person.id, deviceId), device: device.name, owner: d.owner!.id, id, socket, deviceId, token, access, started: now,
      lastInput: now - (resumed?.idleFor ?? 0), until, client, ip, caps: sessionCaps(d, token, deviceId, access), engine: access, ceiling: { kbps: 0, fps: 0 },
      watcher: join ? true : undefined, carriesOn: resumed?.restart,
      delivery: viewerDelivery(socket, join ? undefined : () => viewer.ceiling.kbps, host.requestKeyframe,
        () => stop(host, Close.ended, "Viewer too slow", viewer)) };
    // Consent is this participant's own (none yet), never the previous holder's.
    viewer.caps = sessionCaps(d, token, deviceId, access, viewer);
    viewer.engine = engineMode(viewer.access, viewer.caps);
    let codec = previous?.codec ?? "", options = "";
    // A viewer gets the stream as the controller's settings made it: scaling is theirs, on the page.
    if (join) viewer.ceiling = previous!.ceiling;
    else try {
      const displays = host.health.monitors;
      const display = device.settings.displayId === -1 || device.settings.displayId === undefined
        ? displays.find(m => m.primary) ?? displays[0] : displays.find(m => m.id === device.settings.displayId);
      ({ codec, config: options } = streamConfig(d.server, device.settings, viewerSettings(prefs), viewer.engine,
        { host: host.health.codecs, viewer: readDecoders(prefs.decoders), displayHdr: display?.hdr,
          portrait: isPortraitDisplay(host.health, display?.id) }));
    } catch {
      return socket.close(Close.denied);
    }
    // The settings line starts with width, height, frame rate and bitrate: what a runtime `tune` may not exceed.
    if (!join) { const [, , fps, kbps] = options.split(" ").map(Number); viewer.ceiling = { fps: fps || 0, kbps: kbps || 0 }; }
    if (previous && !join) {
      // Taken over, or its idle control seat taken: the previous holder and its viewers connect again, as viewers of
      // the new stream. A request still waiting for approval simply ends.
      const handOver = takeover || idleSeat;
      stop(host, handOver ? Close.rejoin : Close.ended, takeover ? "Ended by takeover" : idleSeat ? `${person.name} took control` : "A manager connected");
      if (takeover) {
        activity(d.owner!.id, person.name, "Session", `Took over ${previous.user}'s session`, device.name, deviceId, ip);
        notify([previous.person, deviceOwner(d, deviceId)].filter(p => p !== person.id),
          { kind: "control", deviceId, title: `${person.name} took control of ${device.name}`, body: `${previous.user} was in control and now watches.` });
      }
    }
    if (join) host.watchers.push(viewer);
    else host.viewer = viewer;
    socket.on("close", code => {
      if (!live(host, viewer)) return;
      if (code === STREAM_RESTART_CLOSE && !viewer.pending && !viewer.watcher) stop(host, STREAM_RESTART_CLOSE, "Viewer restarted the stream");
      else stop(host, Close.ended, code === 1006 ? "Viewer connection lost" : "Viewer disconnected", viewer);
    });
    socket.on("message", (input, isBinary) => {
      // revalidate() removes the viewer the moment access changes, so input needs no file read.
      if (!live(host, viewer)) return;
      const now = Date.now();
      if (!isBinary && Buffer.isBuffer(input) && input.length === 8 && input.toString() === "keyframe") {
        const holder = host.viewer;
        if (!viewer.pending && now < viewer.until && holder && !holder.pending && now < holder.until) {
          viewer.delivery.keyframe();
        }
        return;
      }
      if (now >= viewer.until && !recheck(host, viewer)) return;
      // A watcher can ping. Input, display changes, quality and statistics are the controller's.
      if (viewer.watcher) {
        if (isBinary || input.toString().length > 64) return stop(host, Close.ended, "Invalid or excessive input", viewer);
        if (input.toString() === "ping") socket.send(JSON.stringify({ pong: true, hostRttMs: viewer.pending ? undefined : hostRtt(host) }));
        return;
      }
      // Clipboard and file frames have their own checks and limits (transfer.ts). Their paced bytes don't count as an input backlog.
      const transfer = viewerTransfer(viewer, input, isBinary);
      if (transfer) return transfer === "invalid" ? stop(host, Close.ended, "Invalid transfer") : undefined;
      const line = isBinary ? "" : input.toString();
      if (isBinary || line.length > (line.startsWith("virtual edit ") ? 12301 : 64) || host.socket.bufferedAmount - transferBacklog(viewer) > 65536) return stop(host, Close.ended, "Invalid or excessive input");
      if (line === "ping") return socket.send(JSON.stringify({ pong: true, hostRttMs: viewer.pending ? undefined : hostRtt(host) }));
      // Nothing reaches the host before the owner approves, and waiting is not activity.
      if (viewer.pending) return;
      // Whether the tab is in front. Not input: it neither counts as activity nor needs input permission.
      if (line === "focus 0" || line === "focus 1") {
        const front = line === "focus 1";
        viewer.away = front ? undefined : viewer.away ?? now;
        if (front && viewer.throttled) {
          // Back in front: the full quality returns at once, not at the next check.
          viewer.throttled = false;
          applyTune(host, viewer);
          socket.send(JSON.stringify({ throttled: false }));
        }
        return;
      }
      // The quality the viewer wants now, held to what the stream started with and not more than about four times
      // a second. Any session may ask: it can only lower the stream. Old hosts ignore it (health `liveTune`).
      if (line.startsWith("tune ")) {
        const tune = readTune(line, viewer.ceiling);
        if (!tune || (viewer.lastTune !== undefined && now - viewer.lastTune < 250)) return;
        viewer.lastTune = now;
        viewer.tune = tune;
        return applyTune(host, viewer);
      }
      if (line === "stats") {
        // The stats overlay polls the engine (engine README, "Stream statistics"). Managers only, at most about once a
        // second, and not activity. Hosts and engines that don't answer simply leave the overlay's host rows empty.
        if (!viewer.manager || (viewer.lastStats !== undefined && now - viewer.lastStats < 900)) return;
        viewer.lastStats = now;
        return host.socket.send(JSON.stringify({ op: "stats", id }));
      }
      // Input for a permission prompt names it, so nothing meant for the desktop or an earlier prompt lands on it. What
      // comes too late is dropped. Access is checked again for every line.
      const forPrompt = /^uac ([0-9a-f]{32}) (.+)$/.exec(line);
      if (forPrompt || (administrative(viewer) && !withoutHelper() && HELPER_LINE.test(line))) {
        const [, prompt, action = line] = forPrompt ?? [];
        if (!allowedInput("full", action) || !HELPER_LINE.test(action) || (prompt && action.startsWith("relative")))
          return stop(host, Close.ended, "Input denied");
        if (!permitted(host, viewer) || !administrative(viewer)) return;
        // A key that comes up while the computer locks still has to come up: the helper lets go once it can.
        if (!prompt && host.health?.secureDesktop && !/^(up|release) /.test(action)) return;
        viewer.lastInput = now;
        const shown = host.media?.display;
        return uacLink(deviceId)?.input(action, prompt, shown?.length === 5 ? shown.readInt32BE(1) : undefined);
      }
      // A secure screen takes no remote input. The host drops it too; nothing typed for it leaves this server, and it
      // is not activity. Choosing which display to watch still works.
      if (host.health?.secureDesktop && !line.startsWith("display ")) return;
      // A manager switching the host's virtual display: only a mode the host offers, only when the stream may switch
      // displays, and not more than every two seconds. The host checks its own opt-in, the lock and the permission again.
      if (line.startsWith("virtual ")) {
        const virtual = /^virtual (off|on (\S+))$/.exec(line);
        const offer = host.health?.virtualDisplay;
        if (!viewer.manager || !viewer.caps.displays || !offer) return;
        if (virtual) {
          if (offer.state === "unavailable" || (virtual[2] !== undefined && !offer.modes.includes(virtual[2]))) return;
        } else if (!line.startsWith("virtual edit ") || !canEdit(line.slice(13), offer)) return;
        if (viewer.lastVirtual && now - viewer.lastVirtual < 2000) return;
        viewer.lastVirtual = now;
        activity(viewer.owner, viewer.user, "Session", !virtual ? "Display change requested" : virtual[2] ? `Virtual display turned on at ${virtual[2]}` : "Virtual display turned off", viewer.device, viewer.deviceId, viewer.ip);
        viewer.lastInput = now;
        return host.socket.send(JSON.stringify({ op: "input", id, line }));
      }
      // Elevated keys are strong and rare: they are checked against the account file now, not the last snapshot, so a
      // revocation is felt on the very next key.
      if (line === "attention" && !permitted(host, viewer)) return;
      const selection = /^display (-1|0|[1-9][0-9]?)$/.exec(line);
      if (selection) {
        if (!viewer.caps.displays) return;
        const displayId = Number(selection[1]);
        if (!host.health || (displayId !== -1 && !host.health.monitors.some(m => m.id === displayId))) return;
        if (viewer.lastSwitch && now - viewer.lastSwitch < 500) return;
        viewer.lastSwitch = now;
      } else if (!allowedInput(viewer.access, line, viewer.caps.elevated) || !permitsLine(viewer.caps, line)) {
        // Input already in flight when the viewer chose a lower level must not end the stream.
        if (now < (viewer.inputGraceUntil ?? 0)) return;
        return stop(host, Close.ended, "Input denied");
      }
      viewer.lastInput = now;
      host.socket.send(JSON.stringify({ op: "input", id, line }));
    });
    const priorApproval = resumed?.approved && rank(resumed.approved) >= rank(access);
    viewer.approved = priorApproval ? resumed?.approved : undefined;
    if (policy(d, deviceId).requireApproval && !manager && !priorApproval) {
      viewer.pending = { codec, options, displayId: device.settings.displayId ?? -1, expires: now + APPROVAL_MS };
      activity(viewer.owner, memberLabel(d, person.id), "User", `Approval requested for ${access} access`, device.name, deviceId, ip);
      // Shown to everyone who manages the device; the first answer resolves it for all of them.
      notify(managersOf(d, deviceId), { kind: "approval", key: "approval:" + id, ref: id, deviceId, state: "pending",
        title: `${memberLabel(d, person.id)} asks to connect to ${device.name}`, body: LEVEL[access] });
      socket.send(JSON.stringify({ pending: "approval" }));
      return;
    }
    proceed(host, viewer, codec, options, device.settings.displayId ?? -1);
  });
}

/**
 * Starts an approved stream, unless the computer asks its person before each connection: then Remote Connect asks, and the
 * stream starts only on their answer (the "consent" reply in register). Remote Connect refuses a start it didn't allow.
 */
function proceed(host: Host, viewer: Viewer, codec: string, options: string, displayId: unknown) {
  if (!host.health?.askFirst || viewer.consent) return viewer.watcher ? watch(host, viewer) : begin(host, viewer, codec, options, displayId);
  viewer.pending = { codec, options, displayId, expires: Math.min(viewer.until, Date.now() + CONSENT_MS), local: true };
  viewer.socket.send(JSON.stringify({ pending: "approval", by: "computer" }));
  // Remote Connect binds the answer to this request: the same id, viewer and settings, and no more access than asked.
  // A viewer joining a running stream is asked about too (join): each connection is the person's to allow.
  host.socket.send(JSON.stringify({ op: "consent-request", id: viewer.id, access: viewer.access, viewer: viewer.user, options, elevated: viewer.caps.elevated, clipboard: viewer.caps.clipboard,
    join: viewer.watcher }));
}

/**
 * Joins a viewer to the running stream: records the session, sends the stream's codec, and asks the host for the
 * keyframe their picture starts from. No engine starts.
 */
function watch(host: Host, viewer: Viewer) {
  const holder = host.viewer;
  if (!holder || holder.pending || !holder.codec) return stop(host, Close.rejoin, "The shared stream ended", viewer);
  if (viewer.pending) viewer.started = viewer.lastInput = Date.now();
  delete viewer.pending;
  resumable.delete(resumeKey(viewer.token, viewer.deviceId));
  let restarted;
  try {
    restarted = recordStream(viewer);
  } catch {
    host.watchers = host.watchers.filter(w => w !== viewer);
    return viewer.socket.close(1011, "Cannot record session");
  }
  if (!restarted) activity(viewer.owner, viewer.user, "Session", `Joined ${holder.user}'s session as a viewer`, viewer.device, viewer.deviceId, viewer.ip);
  const media = host.media;
  const display = media?.display?.length === 5 ? media.display.readInt32BE(1) : undefined;
  // liveTune: true keeps the page from reconnecting to change quality; its tune lines go nowhere (the controller's settings apply).
  viewer.socket.send(JSON.stringify({ codec: holder.codec, sessionId: viewer.id, access: viewer.access, displayId: display ?? -1,
    permissions: viewer.caps, liveTune: true, shared: true, secureDesktop: host.health?.secureDesktop ?? null, permissionPrompts: promptsWork(viewer.deviceId) }));
  if (host.health?.secureDesktop === "locked") showSecure(host, viewer.deviceId, [viewer]);
  if (uacLink(viewer.deviceId)?.prompt) showPrompt(viewer.deviceId, [viewer]);
  if (media?.color) viewer.socket.send(JSON.stringify({ colorFormat: media.color[1] === 1 ? "hdr" : media.color[1] === 2 ? "444" : "sdr" }));
  viewer.delivery.keyframe();
  announce(host, restarted ? undefined : `${viewer.user} joined as a viewer`, viewer);
}

/** Starts a stream the viewer may run now: records it, tells the viewer its mode and permissions, and starts the host. */
function begin(host: Host, viewer: Viewer, codec: string, options: string, displayId: unknown) {
  // Waiting for the owner is neither part of the session nor inactivity.
  if (viewer.pending) viewer.started = viewer.lastInput = Date.now();
  delete viewer.pending;
  resumable.delete(resumeKey(viewer.token, viewer.deviceId));
  // Back from being away: the held slot is theirs again.
  if (holds.get(viewer.deviceId, Date.now())?.person === viewer.person) holds.release(viewer.deviceId);
  let restarted;
  try {
    restarted = recordStream(viewer);
  } catch {
    delete host.viewer;
    return viewer.socket.close(1011, "Cannot record session");
  }
  if (!restarted) activity(viewer.owner, viewer.user, "Session", viewer.access === "full" ? "Session started" : `Session started with ${LEVEL[viewer.access]} access`, viewer.device, viewer.deviceId, viewer.ip);
  viewer.codec = codec;
  host.media = {};
  viewer.socket.send(JSON.stringify({ codec, sessionId: viewer.id, access: viewer.access, displayId, permissions: viewer.caps, liveTune: host.health?.liveTune === true, secureDesktop: host.health?.secureDesktop ?? null, permissionPrompts: promptsWork(viewer.deviceId) }));
  if (uacLink(viewer.deviceId)?.prompt) showPrompt(viewer.deviceId, [viewer]);
  if (host.health?.secureDesktop === "locked") showSecure(host, viewer.deviceId, [viewer]);
  // The page can show a session without a picture, so a locked computer keeps the stream waiting instead of failing it.
  host.socket.send(JSON.stringify({ op: "start", id: viewer.id, admin: viewer.admin, access: viewer.engine, options, viewer: viewer.user, permissions: viewer.caps, waitLocked: true }));
  // The helper may take this session's input from now on, and shows it the lock screen if there is one.
  uacLink(viewer.deviceId)?.tick();
  openRelay(viewer, { id: viewer.id, viewer: viewer.socket, host: host.socket,
    // Asked for every clipboard message and file chunk: a revocation applies to the very next one, not at the next timer pass.
    allowed: () => permitted(host, viewer),
    log: text => activity(viewer.owner, viewer.user, "Session", text, viewer.device, viewer.deviceId, viewer.ip) });
  announce(host, restarted ? undefined : `${viewer.user} ${viewer.access === "view" ? "is watching" : "is in control"}`, viewer);
}

const idleLimit = (d: AuthData) => Number(d.server.session_idle_timeout_minutes ?? 30) * 60000;

/** Checks one stream at once when its known limit has passed. Returns whether it still runs. */
function recheck(host: Host, viewer: Viewer) {
  try {
    const d = load();
    check(d, host, viewer, idleLimit(d));
  } catch {
    stop(host, Close.ended, "Authorization unavailable", viewer);
  }
  return live(host, viewer);
}

/**
 * What this stream may do right now, or undefined when it may do nothing (ended, waiting for approval, expired). Checks the
 * stream against the account file again, the same check the timer and every changing request run (check), so a clipboard
 * message, a file chunk or an elevated key is refused or the stream ended the moment permission is gone. The file is read
 * again only when it changed or a quarter of a second has passed (grants and temporary permissions also end by the clock).
 */
function permitted(host: Host, viewer: Viewer): Capabilities | undefined {
  if (!live(host, viewer) || viewer.pending || Date.now() >= viewer.until) return undefined;
  const stamp = authStamp(), now = Date.now();
  if (!stamp || viewer.checked?.stamp !== stamp || now - viewer.checked.at >= 250) {
    try { const d = load(); check(d, host, viewer, idleLimit(d)); }
    catch { stop(host, Close.ended, "Authorization unavailable", viewer); }
    viewer.checked = { stamp, at: now };
  }
  return live(host, viewer) && !viewer.pending ? viewer.caps : undefined;
}

/** Ping every socket so dead connections close and both ends can reconnect. */
// Sockets from handleUpgrade never emit "connection", so each one is first seen here: it gets its pong
// listener and one interval to answer. Only a socket that missed a ping is closed.
function heartbeat(...servers: WebSocketServer[]) {
  const seen = new WeakSet<WebSocket>();
  const alive = new WeakSet<WebSocket>();
  return setInterval(() => {
    for (const server of servers) for (const ws of server.clients) {
      if (!seen.has(ws)) {
        seen.add(ws);
        ws.on("pong", () => alive.add(ws));
      } else if (!alive.has(ws)) {
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      probeHost(ws);
    }
  }, HEARTBEAT_MS).unref();
}

function credentialMatches(stored: string | undefined, presented: string) {
  if (!stored) return false;
  const a = Buffer.from(stored), b = Buffer.from(hashToken(presented));
  return a.length === b.length && timingSafeEqual(a, b);
}

function receiveRevocation(socket: WebSocket, id: string, client: string, key: string, ip: string) {
  const challenge = randomBytes(32).toString("base64url");
  const proof = (label: string) => createHmac("sha256", Buffer.from(key, "base64url"))
    .update(`${label}:${id}:${client}:${challenge}`).digest();
  const deadline = setTimeout(() => socket.terminate(), 5000).unref();
  socket.once("close", () => clearTimeout(deadline));
  socket.once("message", (message, binary) => {
    try {
      if (binary) return socket.close(1008);
      const raw = JSON.parse(message.toString())?.proof;
      if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(raw) ||
          !timingSafeEqual(Buffer.from(raw, "base64url"), proof("unpair"))) return socket.close(1008);
      const removed = update(data => {
        if (!data.owner || deviceRevocationKey(data, id) !== key) throw denied();
        const device = data.devices.find(device => device.id === id);
        if (!device) return;
        removeDevice(data, id);
        return { owner: data.owner.id, name: device.name };
      });
      if (removed) {
        systems.delete(id);
        activity(removed.owner, removed.name, "Pairing", "Unpaired from computer", removed.name, id, ip);
        revalidate();
      }
      socket.send(JSON.stringify({ confirmation: proof("confirmed").toString("base64url") }), () => socket.close(1000));
    } catch {
      socket.close(1011, "Unpair failed");
    }
  });
  socket.send(JSON.stringify({ challenge, proof: proof("dashboard").toString("base64url") }));
}

// This authenticated host link carries a single audit event and cannot register a streaming host.
const emergencyLockPath = "/api/host/emergency-lock";
function receiveEmergencyLock(socket: WebSocket, deviceId: string, owner: string, credentialHash: string, ip: string) {
  const deadline = setTimeout(() => socket.terminate(), 5000).unref();
  socket.once("close", () => clearTimeout(deadline));
  socket.once("message", (frame, binary) => {
    if (binary) return socket.close(Close.denied);
    try {
      const event = JSON.parse(frame.toString());
      if (event?.op !== "emergency-lock" || typeof event.id !== "string" || !/^[a-f0-9]{32}$/.test(event.id) ||
          typeof event.locked !== "boolean" || !Number.isSafeInteger(event.at) || event.at < 0 || event.at > 8.64e15)
        return socket.close(Close.denied);
      const data = load();
      const device = data.devices.find(device => device.id === deviceId);
      if (data.owner?.id !== owner || device?.credentialHash !== credentialHash) return socket.close(Close.denied);
      recordEmergencyLock(owner, deviceId, device.name, event.id, event.locked, event.at, ip);
      notify(managersOf(data, deviceId), { kind: "security", key: "lock:" + event.id, deviceId,
        title: `Remote Connect ${event.locked ? "stopped" : "started"} on ${device.name}` });
      socket.send(JSON.stringify({ op: "emergency-lock-recorded", id: event.id }), () => socket.close());
    } catch {
      socket.close(1011, "Unable to record emergency lock event");
    }
  });
}

export function mountEngine(server: Server) {
  server.once("listening", recoverStreams);
  const desktop = new WebSocketServer({ noServer: true, maxPayload: 17 * 1024 * 1024 });
  const lockEvents = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const enrolling = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const revocations = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const viewers = new WebSocketServer({ noServer: true, maxPayload: VIEWER_MAX_PAYLOAD });
  const timer = setInterval(revalidate, 250).unref();
  const pings = heartbeat(desktop, enrolling, viewers, terminalServer, filesServer);
  server.on("close", () => {
    clearInterval(timer);
    clearInterval(pings);
    for (const socket of [...desktop.clients, ...lockEvents.clients, ...enrolling.clients, ...revocations.clients, ...viewers.clients, ...terminalServer.clients, ...filesServer.clients]) socket.terminate();
  });
  server.on("upgrade", (req, socket, head) => {
    // Node removes its own error listener before "upgrade": without one, a reset socket would crash the server.
    socket.on("error", () => socket.destroy());
    const reject = (status = "403 Forbidden", headers = "") => {
      socket.end(`HTTP/1.1 ${status}\r\n${headers}Connection: close\r\n\r\n`, () => socket.destroy());
      setTimeout(() => socket.destroy(), 1000).unref();
    };
    try {
      const url = req.url ?? "";
      // Computers paired at an earlier address stay connected through it while another domain is in use. With none in
      // use only this computer and, in lan mode, the home network get in, as the app says before it stops using one.
      if (config.mode !== "proxy" && unusedAddress(req)) return reject();
      // Host apps are not browsers: refuse anything a web page could open.
      if (url === "/api/enroll" || url === "/api/host" || url === "/api/host/revoke" || url === emergencyLockPath) {
        if (req.headers.origin || req.headers.cookie) return reject();
      }
      if (url === "/api/host/revoke") {
        const id = req.headers["x-remote-device"], challenge = req.headers["x-remote-challenge"];
        if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) ||
            typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return reject("401 Unauthorized");
        const data = load();
        const key = data.owner && deviceRevocationKey(data, id);
        if (!key) return reject("401 Unauthorized");
        revocations.handleUpgrade(req, socket, head, ws => {
          ws.on("error", () => ws.terminate());
          receiveRevocation(ws, id, challenge, key, clientAddress(req));
        });
        return;
      }
      if (url === "/api/enroll") {
        if (!enrollUpgrade(enrolling, req, socket, head)) reject("429 Too Many Requests");
        return;
      }
      if (url === "/api/host" || url === emergencyLockPath) {
        const deviceId = req.headers["x-remote-device"];
        const auth = req.headers.authorization ?? "";
        const credential = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (typeof deviceId !== "string" || !/^[a-f0-9]{32}$/.test(deviceId) || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return reject("401 Unauthorized");
        const d = load();
        const device = d.devices.find(x => x.id === deviceId);
        // Only this answer makes a host app forget its credential. An account file without an owner (wrong path,
        // fresh install) says nothing about the device, so hosts keep their credential and retry.
        if (!d.owner || !device || !credentialMatches(device.credentialHash, credential))
          return reject("401 Unauthorized", d.owner ? "X-Remote-Credential: revoked\r\n" : "");
        (url === emergencyLockPath ? lockEvents : desktop).handleUpgrade(req, socket, head, ws => {
          ws.on("error", () => ws.terminate());
          const ip = clientAddress(req);
          if (url === emergencyLockPath) receiveEmergencyLock(ws, deviceId, d.owner!.id, device.credentialHash!, ip);
          else register(ws, deviceId, d.owner!.id, device.name, device.credentialHash!, ip);
        });
        return;
      }
      if (pendingApproval(load(), session(req))) return reject();
      // The owner's terminal (terminal.ts): same origin and the owner's session, checked there.
      if (terminalUpgrade(req, socket, head, reject)) return;
      // The file manager (files.ts): same origin and a signed-in session, then access checked there.
      if (filesUpgrade(req, socket, head, reject)) return;
      const id = /^\/api\/stream\/([a-f0-9]{32})$/.exec(url)?.[1];
      checkSameOrigin(req);
      const token = session(req);
      if (!id || !token || !accessFor(load(), token, id)) return reject();
      viewers.handleUpgrade(req, socket, head, ws => {
        ws.on("error", () => ws.terminate());
        attach(ws, token, id, clientName(req.headers["user-agent"]), clientAddress(req));
      });
    } catch (error) {
      // A refusal stays one; anything unexpected (a locked account file) is a fault, not a verdict on the client.
      reject(error instanceof HttpError && error.status < 500 ? "403 Forbidden" : "503 Service Unavailable");
    }
  });
}

function label(value: unknown) {
  const name = text(value);
  if (!name || name.length > 60 || /[\x00-\x1f\x7f-\x9f]/.test(name)) throw new HttpError(400, "Enter a device name of up to 60 characters.");
  return name;
}

const initial = (name: string) => name.slice(0, 1).toUpperCase() || "?";

/** The Owner, for everyone. Members see the name and username. */
function ownerRow(d: AuthData, you: boolean, lastActive?: string) {
  const o = d.owner!;
  const base = { id: ownerUserId(d), accountId: ownerUserId(d), primaryOwner: true, name: o.name, username: o.username, initials: initial(o.name), role: "Owner", you };
  if (!you) return base;
  return { ...base, lastActive,
    methods: [d.password && "Password", d.passkeys.some(p => p.kind !== "key") && "Passkey", d.passkeys.some(p => p.kind === "key") && "Security key", d.totp && "Authenticator"].filter(Boolean).join(", ") };
}

const grantStatus = (g: Grant) => !active(g) ? "Expired" : g.accepted ? "Active" : g.pendingApproval ? "Awaiting approval" : "Invited";

const brieflyDevice = (x: PairedDevice) => ({ id: x.id, name: x.name, type: x.type });

/** What a viewer may see of who has what: grants and devices on what they manage, everything of their own. */
function deviceView(d: AuthData, viewer: string) {
  const mine = new Set(d.devices.filter(x => manages(d, viewer, x.id)).map(x => x.id));
  const server = viewer === ownerUserId(d);
  const brief = (id: string) => ({ id, name: id === ownerUserId(d) ? d.owner!.name : memberAccount(d, id)?.name ?? "" });
  return {
    manages: (deviceId: string) => mine.has(deviceId),
    brief,
    /** The devices an account owns, for the server Owner, that person and whoever else manages each. */
    owned: (id: string) => d.devices.filter(x => x.ownerId === id && (server || mine.has(x.id))).map(brieflyDevice),
    /** What deleting the account would unpair, for whoever may delete it. */
    unpairs: (id: string) => id === viewer || mayManage(d, viewer, id) ? d.devices.filter(x => x.ownerId === id).map(brieflyDevice) : undefined,
  };
}

/** Whose history a viewer reads: their own, and that of the devices they manage or owned until they were removed. */
function activityView(d: AuthData, viewer: string): RecordsView {
  const removed = Object.entries(d.removedDevices ?? {});
  return { person: viewer, administrator: isAdministrator(d, viewer), server: viewer === ownerUserId(d),
    devices: [...d.devices.filter(x => manages(d, viewer, x.id)).map(x => x.id), ...removed.filter(([, owner]) => owner === viewer).map(([id]) => id)],
    others: [...d.devices.filter(x => !manages(d, viewer, x.id)).map(x => x.id), ...removed.filter(([, owner]) => owner !== viewer).map(([id]) => id)] };
}

/** The computer coming online or going offline. The device page says which it is now, and History keeps them all. */
const cameOrWent = (e: { tag: string; text: string }) => e.tag === "Device" && (e.text === "Connected" || e.text === "Disconnected");
/** An event with the person who did it, unless it was this server or the computer itself. An account can have either name too. */
const byWhom = (d: AuthData, e: { user: string; text: string }, device: string) =>
  !e.user || ((e.user === "Remote" || e.user === device) && ![d.owner, ...(d.members ?? [])].some(p => p?.name === e.user)) ? e.text : `${e.user}: ${e.text}`;

/** The grant fields the page shows. */
const grantRow = (d: AuthData, g: Grant) => ({
  id: g.id, deviceId: g.deviceId, device: d.devices.find(x => x.id === g.deviceId)?.name, access: g.access,
  expires: g.expiresAt ? new Date(g.expiresAt).toISOString() : undefined, hours: g.hours,
  inviteUntil: g.accepted ? undefined : new Date(g.inviteUntil).toISOString(), pendingApproval: !!g.pendingApproval && active(g),
  status: grantStatus(g), permissions: grantPermissions(g),
});

/** Everyone with an account, one row each, with their access to the devices this viewer manages. */
function people(d: AuthData, viewer: string, view: ReturnType<typeof deviceView>, lastSignIn: Map<string, string>) {
  const admin = isAdministrator(d, viewer);
  const sharing = d.devices.some(x => view.manages(x.id));
  return (d.members ?? []).filter(m => admin || m.id === viewer || (sharing && approved(d, m.id))).map(m => {
    const you = m.id === viewer;
    const base = { id: "person " + m.id, accountId: m.id, username: m.username, name: m.name || m.username, initials: initial(m.name || m.username), role: roleOf(d, m.id), you,
      status: m.waiting ? "Awaiting approval" : "Active", pendingApproval: !!m.waiting,
      grants: d.grants.filter(g => g.userId === m.id && (you || view.manages(g.deviceId))).map(g => grantRow(d, g)), owns: view.owned(m.id), unpairs: view.unpairs(m.id) };
    // Someone who only shares their own devices sees who there is to share with, and nothing about their account.
    if (!admin && !you) return base;
    const end = accessEnd(d, m.id);
    return { ...base, canChangeRole: !m.waiting, canApprove: mayApprove(d, viewer, m.id),
      // When the account ends, and for a person not yet approved the hours it will last from approval.
      expiresAt: end === null ? null : new Date(end).toISOString(), pendingHours: m.waiting?.hours,
      methods: [m.password && "Password", m.passkeys?.some(p => p.kind !== "key") && "Passkey", m.passkeys?.some(p => p.kind === "key") && "Security key", m.totp && "Authenticator"].filter(Boolean).join(", ") || "None",
      lastActive: lastSignIn.get(m.id) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Who else has access to a device, for its managers. */
function devicePeople(d: AuthData, deviceId: string) {
  return d.grants.filter(g => g.userId && g.deviceId === deviceId).map(g => {
    const owner = g.userId === ownerUserId(d);
    const now = held(d, g.userId, deviceId);
    return { accountId: g.userId, name: owner ? d.owner!.name : memberAccount(d, g.userId)?.name ?? "", username: owner ? d.owner!.username : memberAccount(d, g.userId)?.username ?? "", role: roleOf(d, g.userId),
      access: now?.access ?? g.access, permissions: now?.permissions ?? grantPermissions(g), grantId: g.id,
      expires: g.expiresAt ? new Date(g.expiresAt).toISOString() : null, status: grantStatus(g) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Removes temporary devices whose time is up and revokes their credentials. revalidate() then closes their host links.
 * Runs on every pass; reads the file only when a temporary device has expired.
 */
function sweepTemporary() {
  try {
    const now = Date.now();
    if (!load().devices.some(dev => dev.expiresAt !== undefined && dev.expiresAt <= now)) return;
    const done = update(d => {
      const ended = d.devices.filter(dev => dev.expiresAt !== undefined && dev.expiresAt <= now);
      for (const dev of ended) removeDevice(d, dev.id);
      return { owner: d.owner?.id ?? "", ended };
    });
    for (const dev of done.ended) {
      systems.delete(dev.id);
      activity(done.owner, "Remote", "Pairing", "Temporary device removed when its time ended", dev.name, dev.id);
    }
  } catch { /* the account file is busy or unreadable: the next pass tries again */ }
}

/** When a device is removed automatically, as the API reads it: one of the choices, or "never". */
function readExpiry(raw: unknown) {
  if (raw === "never") return null;
  if (typeof raw === "string" && raw in REMOVE_AFTER) return Date.now() + REMOVE_AFTER[raw as RemoveAfter];
  throw new HttpError(400, "Choose 1 hour, 1 day, 7 days or never.");
}

export const deviceRoutes: Routes = {
  ...pairingRoutes,
  ...devicePermissionRoutes,
  ...approvalRoutes,
  "GET /api/dashboard": async (req, res) => {
    const d = load();
    const token = session(req);
    const account = identity(token, d);
    if (!account || !d.owner) throw denied();
    const admin = isAdministrator(d, account.id);
    const server = account.id === ownerUserId(d);
    const view = deviceView(d, account.id);
    const { history, events, lastSeen, lastSignIn } = records(d.owner.id, activityView(d, account.id));
    const devices = d.devices.flatMap(dev => {
      const manager = view.manages(dev.id);
      const maximum = accessFor(d, token, dev.id);
      if (!maximum) return [];
      const access = localMode(maximum, hosts.get(dev.id)?.health);
      const host = hosts.get(dev.id);
      const online = host?.socket.readyState === WebSocket.OPEN;
      // Everyone with access sees whether the host is on, its monitors and whether input works; load, uptimes, codecs and local limits are
      // for its managers.
      const health = !online || !host.health ? undefined : manager ? host.health : { enabled: host.health.enabled, monitors: host.health.monitors, liveTune: host.health.liveTune,
        adminInput: host.health.adminInput, secureDesktop: host.health.secureDesktop } as Health;
      const system = systems.get(dev.id);
      // Fields nobody has reported stay empty, and the pages hide them. Streams always pass through this dashboard.
      return [{ id: dev.id, type: dev.type, name: dev.name,
        owns: dev.ownerId === account.id, manages: manager, owner: manager || server ? view.brief(dev.ownerId) : undefined, people: manager ? devicePeople(d, dev.id) : undefined, expiresAt: dev.expiresAt ? new Date(dev.expiresAt).toISOString() : null, askFirst: host?.health?.askFirst === true,
        organization: manager ? dev.organization : undefined, access, accountAccess: maximum,
        permissions: sessionCaps(d, token, dev.id, access), terminal: mayTerminal(d, token, dev.id),
        // Whether this person's account includes file transfer on the device, whatever its privacy settings say now.
        fileTransfer: permissionsFor(d, token, dev.id).files,
        // Someone the device is shared with gets the display and codec their page starts from, and whether files are off.
        policy: manager ? policy(d, dev.id) : { privacy: { files: policy(d, dev.id).privacy.files } },
        permissionPrompts: dev.ownerId === account.id && online ? uacState(dev.id, dev.uac) : undefined,
        settings: manager ? dev.settings : { displayId: dev.settings.displayId, video_codec: dev.settings.video_codec },
        status: !online ? "offline" : host.viewer || holds.get(dev.id, Date.now()) ? "connected" : "online", needsPairing: !dev.credentialHash, health,
        // Every viewer sees what kind each display is and where it sits, so they can group and arrange them. The
        // owner-only virtual display offer is not part of it.
        displays: health && host?.health ? viewDisplays(host.health.monitors, host.health.virtualDisplay?.screens).map(d => ({ ...d, resolution: `${d.width} x ${d.height}` })) : undefined,
        os: manager ? system?.os ?? "" : "", host: manager && system?.version ? "Remote Connect " + system.version : "", pinned: false, address: "",
        lastUsed: online ? new Date(host.seen).toISOString() : lastSeen.get(dev.id) ?? "",
        path: "Relayed", activity: events.filter(e => e.deviceId === dev.id && !cameOrWent(e)).slice(0, 10).map(e => [byWhom(d, e, dev.name), e.time]) }];
    });
    // The server Owner may remove any device and end any session, so they see which ones there are. Nothing more.
    const otherDevices = server ? d.devices.filter(dev => !accessFor(d, token, dev.id)).map(dev => ({ id: dev.id, name: dev.name, type: dev.type,
      status: hosts.get(dev.id)?.socket.readyState !== WebSocket.OPEN ? "offline" : hosts.get(dev.id)!.viewer ? "connected" : "online", owner: view.brief(dev.ownerId) })) : undefined;
    const ownerGrants = d.grants.filter(g => g.userId === ownerUserId(d) && (server || view.manages(g.deviceId))).map(g => grantRow(d, g));
    const users = [{ ...ownerRow(d, server, lastSignIn.get(ownerUserId(d))), status: "Active", owns: view.owned(ownerUserId(d)), grants: ownerGrants }, ...people(d, account.id, view, lastSignIn)];
    // A device held for someone whose tab went away still has their session: it is listed, marked `held`, so a manager
    // can see and take it over (connecting names its id) and the person can end it.
    const parked = d.devices.flatMap(dev => {
      const h = holds.get(dev.id, Date.now());
      const kept = h && !hosts.get(dev.id)?.viewer ? heldViewers.get(h.sessionId) : undefined;
      return kept ? [kept] : [];
    });
    // Everyone with access to a device sees who is connected to it, whoever that is, and the server Owner sees every
    // session. Whether this person may end one is decided here, and again when they try (DELETE /api/sessions/:id).
    // Another person's address and client are for the device's managers.
    const seats = new Map<Viewer, Seat>();
    for (const h of hosts.values()) for (const v of participantsOf(h)) seats.set(v, seatOf(h, v));
    const sessions = [...seats.keys(), ...parked].flatMap(v => {
      if (!v) return [];
      const person = identity(v.token, d);
      const mine = person?.id === account.id;
      if (!person || !(mine || server || accessFor(d, token, v.deviceId))) return [];
      const details = mine || view.manages(v.deviceId);
      return [{ username: person.username, id: v.id, userId: person.id, deviceId: v.deviceId, user: person.name, initials: person.name[0],
        role: roleOf(d, person.id), client: details ? v.client : "", ip: details ? v.ip : "", minutes: Math.floor((Date.now() - v.started) / 60000),
        since: new Date(v.started).toISOString(), access: v.access, permissions: v.caps, pending: !!v.pending, waitingForComputer: v.pending?.local, held: parked.includes(v) || undefined,
        seat: seats.get(v), canDisconnect: mayEnd(d, account.id, person.id, v.deviceId) }];
    });
    const up = Math.floor(process.uptime());
    const services = [{ id: "dashboard", name: "Remote", status: "running", version: config.version,
      uptime: Math.floor(up / 3600) + "h " + Math.floor(up / 60) % 60 + "m " + up % 60 + "s" }];
    const hostInfo = [["Registered devices", String(devices.length)], ["Online devices", String(devices.filter(dev => dev.status !== "offline").length)],
      ["Active sessions", String(sessions.length)]];
    send(res, 200, { devices, otherDevices, mayAddDevices: mayAddDevices(d, account.id), users, waiting: waitingAccounts(d).filter(m => mayApprove(d, account.id, m.id)).length, sessions, history, events, services, hostInfo, me: selfView(d, account, token),
      personal: preferences(d, account), ...(admin ? { server: d.server, policies: { adminsAddDevices: adminsAddDevices(d) } } : {}) });
  },
  "PATCH /api/devices/:id": async (req, res, params) => {
    const body = await jsonBody<{ name: string; type: string; organization?: { group: string; notes: string; notify: boolean }; settings: Record<string, unknown> }>(req);
    const changed = update(d => {
      const device = d.devices.find(dev => dev.id === params.id);
      // Renaming and device-wide settings are for the device's managers, whatever access someone else has to stream.
      const person = identity(session(req), d);
      if (!device || !person || !manages(d, person.id, device.id)) throw denied();
      if (body.organization !== undefined) {
        const info = body.organization;
        if (!info || typeof info.group !== "string" || info.group.length > 50 || typeof info.notes !== "string" || info.notes.length > 500 ||
            typeof info.notify !== "boolean" || /[\x00-\x1f]/.test(info.group + info.notes)) throw new HttpError(400, "Invalid device details.");
        device.organization = { group: info.group.trim(), notes: info.notes.trim(), notify: info.notify };
      }
      const before = { name: device.name, type: device.type };
      device.name = label(body.name);
      if (body.type !== undefined) {
        if (!DEVICE_TYPES.includes(body.type)) throw new HttpError(400, "Invalid device type.");
        device.type = body.type;
      }
      if (body.settings !== undefined) device.settings = checkedSettings("device", body.settings);
      const renamed = device.name !== before.name || device.type !== before.type;
      if (renamed) device.identityChangedAt = Math.max(Date.now(), (device.identityChangedAt ?? 0) + 1);
      return { owner: d.owner!.id, person: person.name, device: device.name,
        identity: renamed ? { name: device.name, type: device.type, changedAt: device.identityChangedAt! } : undefined };
    });
    const host = hosts.get(params.id!);
    if (host && changed.identity) sendIdentity(host, changed.identity);
    activity(changed.owner, changed.person, "Device", "Device updated", changed.device, params.id!, clientAddress(req));
    send(res, 204);
  },
  // Changing when a device is removed automatically, or making it permanent, is for its owner, or the server Owner if they
  // manage it, after a recent
  // sign-in, and is journaled: a temporary pairing never turns permanent without someone choosing it.
  "PATCH /api/devices/:id/expiry": async (req, res, params) => {
    const body = await jsonBody<{ removeAfter?: unknown }>(req);
    const token = session(req);
    const changed = update(d => {
      const device = d.devices.find(dev => dev.id === params.id);
      const who = identity(token, d);
      if (!device || !who || !d.owner || !(owns(d, who.id, device.id) || (who.id === ownerUserId(d) && manages(d, who.id, device.id)))) throw denied();
      requireStepUp(d, token);
      const expiresAt = readExpiry(body.removeAfter);
      if (expiresAt === null) delete device.expiresAt; else device.expiresAt = expiresAt;
      return { owner: d.owner.id, who, device: device.name, text: expiresAt === null ? "Device made permanent" : `Device set to be removed after ${removeAfterLabel(body.removeAfter as RemoveAfter)}` };
    });
    activity(changed.owner, changed.who.name, "Pairing", changed.text, changed.device, params.id!, clientAddress(req), changed.who.id);
    send(res, 204);
  },
  // Its owner, or the server Owner, who keeps the server in order without needing access to the device.
  "DELETE /api/devices/:id": async (req, res, params) => {
    const removed = update(d => {
      const device = d.devices.find(dev => dev.id === params.id);
      const who = identity(session(req), d);
      if (!device || !d.owner || !who || (!owns(d, who.id, device.id) && who.id !== ownerUserId(d))) throw denied();
      removeDevice(d, device.id);
      return { owner: d.owner, who, device };
    });
    systems.delete(removed.device.id);
    activity(removed.owner.id, removed.who.name, "Pairing", "Device removed", removed.device.name, removed.device.id, clientAddress(req), removed.who.id);
    // revalidate() (run after this request) closes the host with Close.removed and ends its stream.
    send(res, 204);
  },
  "PUT /api/settings": async (req, res) => {
    const settings = await jsonBody<Record<string, unknown>>(req);
    update(d => {
      if (!d.owner || !administrator(d, session(req))) throw denied();
      const next = checkedSettings("global", settings);
      // A longer grace period weakens every step-up, so it needs one itself.
      if (reverifyMinutes({ server: next }) > reverifyMinutes(d)) requireStepUp(d, session(req));
      d.server = next;
    });
    send(res, 204);
  },
  // Whether this session may do something on the device now. The page asks before it opens a terminal or the file manager,
  // starts a transfer, uses the clipboard, sends elevated keys or changes the access of a stream, and does nothing when the
  // answer is no. The server enforces every one of these again on the request, the socket and each message; this only lets
  // the page know first. With ?action=terminal|files|clipboard|elevated|input the answer is 204 or 403; without it, the
  // whole picture.
  "GET /api/devices/:id/allowed": async (req, res, params, url) => {
    const d = load();
    const token = session(req);
    const person = identity(token, d);
    if (!person || !d.owner || pendingApproval(d, token)) throw denied();
    const max = accessFor(d, token, params.id!);
    if (!max) throw denied();
    const access = localMode(max, hosts.get(params.id!)?.health);
    const caps = sessionCaps(d, token!, params.id!, access);
    const table = { terminal: mayTerminal(d, token, params.id!), files: caps.files && !filesDenied(d, token, params.id!), clipboard: caps.clipboard,
      elevated: caps.elevated, input: caps.input };
    const action = url.searchParams.get("action");
    if (action === null) return send(res, 200, { access, maxAccess: max, permissions: caps, ...table });
    if (!(action in table)) throw new HttpError(400, "Unknown action.");
    if (!table[action as keyof typeof table]) throw new HttpError(403, "Your account doesn't allow this on this device any more.");
    send(res, 204);
  },
  "POST /api/sessions/:id/access": async (req, res, params) => {
    const body = await jsonBody<{ level?: unknown }>(req);
    const level = body?.level;
    if (!isAccess(level)) throw new HttpError(400, "Choose an access level.");
    const d = load();
    const token = session(req);
    const { host, v } = findSession(params.id) ?? {};
    if (!token || !host || !v || v.pending || v.token !== token || identity(token, d)?.id !== v.person) throw denied();
    // A viewer of someone else's stream has no mode of its own to change.
    if (v.watcher) throw new HttpError(409, "Someone else controls this session. Ask them to leave, or connect again when they do.");
    const max = maxAccess(d, token, v.deviceId);
    if (!max || d.server.native_host_enabled === false ||
        rank(level) > rank(localMode(max, host.health))) throw denied();
    if (!host.health?.liveAccess) throw new HttpError(409, "Update Remote Connect on the device first.");
    if (rank(level) > rank(v.access)) {
      if (level === "full" || managesDevice(d, token, v.deviceId)) requireStepUp(d, token);
      else if (policy(d, v.deviceId).requireApproval && (!v.approved || rank(level) > rank(v.approved)))
        throw new HttpError(403, "Reconnect to request approval for this level.");
    }
    if (level !== v.access) {
      const caps = sessionCaps(d, token, v.deviceId, level);
      const engine = engineMode(level, caps);
      const until = Math.min(d.sessions[hashToken(token)]!.expiresAt, accessUntil(d, token, v.deviceId, level));
      if (until <= Date.now() || host.socket.readyState !== WebSocket.OPEN || v.socket.readyState !== WebSocket.OPEN) throw denied();
      v.inputGraceUntil = rank(level) < rank(v.access) ? Date.now() + 1500 : undefined;
      Object.assign(v, { admin: max === "full", access: level, engine, caps, until, lastInput: Date.now() });
      host.socket.send(JSON.stringify({ op: "access", id: v.id, admin: v.admin, access: engine, permissions: caps }));
      tellHost(host);
      v.socket.send(JSON.stringify({ access: level, permissions: caps }));
      accessChanged(host, v);
      activity(v.owner, v.user, "User", "Changed session access to " + level, v.device, v.deviceId, clientAddress(req));
    }
    send(res, 204);
  },
  // A person may end their own sessions from any of their browsers. Someone else's is ended, or refused, by the server
  // Owner, or by someone who stands above them on that device (access.ts mayEnd).
  "DELETE /api/sessions/:id": async (req, res, params) => {
    const d = load();
    const you = identity(session(req), d);
    const { host, v } = findSession(params.id) ?? {};
    // A held session (its tab was away) has no stream to stop: ending it frees the device.
    const heldOn = !v && you ? d.devices.find(x => holds.get(x.id, Date.now())?.sessionId === params.id) : undefined;
    if (heldOn) {
      const h = holds.get(heldOn.id, Date.now())!;
      if (!mayEnd(d, you!.id, h.person, heldOn.id)) throw denied();
      holds.release(heldOn.id);
      activity(h.owner, you!.name, "Session", h.person === you!.id ? "Ended a held session" : `Ended ${h.user}'s held session`, h.device, heldOn.id, clientAddress(req));
      return send(res, 204);
    }
    if (!host || !v || !you) throw denied();
    const own = v.person === you.id;
    if (!mayEnd(d, you.id, v.person, v.deviceId)) throw denied();
    if (own) stop(host, Close.ended, "Ended by viewer", v);
    else {
      const pending = !!v.pending;
      const person = identity(v.token, d);
      const label = person ? memberLabel(d, person.id) : v.user;
      const now = Date.now();
      for (const [key, until] of denials) if (until <= now) denials.delete(key);
      if (pending) {
        denials.set(v.person + ":" + v.deviceId, now + DENIAL_COOLDOWN_MS);
        resolve("approval:" + v.id, "denied", you.name);
      }
      stop(host, pending ? Close.denied : Close.ended, pending ? "Approval denied" : "Ended by administrator", v);
      activity(d.owner!.id, you.name, "User", pending ? `Declined ${label}'s request` : `Ended ${label}'s session`, v.device, v.deviceId, clientAddress(req));
    }
    send(res, 204);
  },
  // The controller lets more viewers join, or keeps them out by standing on the device (sessions.ts blocks). Viewers
  // already watching stay. It never admits anyone otherwise refused.
  "POST /api/sessions/:id/viewers": async (req, res, params) => {
    const body = await jsonBody<{ allow?: unknown }>(req);
    if (typeof body?.allow !== "boolean") throw new HttpError(400, "Say whether more viewers may join.");
    const d = load();
    const token = session(req);
    const { host, v } = findSession(params.id) ?? {};
    const person = identity(token, d);
    if (!token || !host || !v || !person || v.token !== token || person.id !== v.person) throw denied();
    if (v.pending || seatOf(host, v) !== "control") throw new HttpError(409, "Only the person in control can choose who else may watch.");
    host.restrict = body.allow ? undefined : { standing: standing(d, person.id, v.deviceId), person: person.id };
    activity(v.owner, v.user, "Session", body.allow ? "Allowed more viewers" : "Stopped more viewers from joining", v.device, v.deviceId, clientAddress(req));
    announce(host, body.allow ? `${v.user} allowed more viewers` : `${v.user} stopped more viewers from joining`);
    send(res, 204);
  },
  // The person in control asks for help while a secure screen is up. It only tells the people who manage the device:
  // somebody at the computer has to answer the screen itself.
  "POST /api/sessions/:id/assistance": async (req, res, params) => {
    const d = load();
    const token = session(req);
    const person = identity(token, d);
    const { host, v } = findSession(params.id) ?? {};
    if (!token || !host || !v || !person || v.token !== token || person.id !== v.person) throw denied();
    const reason = host.health?.secureDesktop;
    if (v.pending || seatOf(host, v) !== "control") throw new HttpError(409, "Only the person in control can ask for help.");
    if (!reason) throw new HttpError(409, "The computer takes your input again.");
    // Asking again while the first request waits changes nothing.
    if (!pending("assistance:" + v.id)) {
      const others = managersOf(d, v.deviceId).filter(id => id !== person.id);
      if (!others.length) throw new HttpError(409, "Nobody else manages this device. Someone at the computer has to answer the screen.");
      notify(others, { kind: "assistance", key: "assistance:" + v.id, ref: v.id, deviceId: v.deviceId, state: "pending", title: `${memberLabel(d, person.id)} needs help at ${v.device}`,
        body: reason === "uac" ? promptsWork(v.deviceId) ? "A Windows permission prompt is open. The owner of the device can answer it from their notifications, or anyone in an Administrative session."
          : "A Windows permission prompt is open. Someone at the computer has to answer it."
          : reason === "locked" ? uacLink(v.deviceId)?.lockAllowed ? "The computer is locked. Someone there can unlock it, or anyone in an Administrative session." : "The computer is locked. Someone there has to unlock it." : "A secure Windows screen is open. Someone at the computer has to answer it." });
      clearTimeout(assistance.get(v.id));
      assistance.set(v.id, setTimeout(() => endAssistance(v, "expired"), ASSISTANCE_MS).unref());
      activity(v.owner, v.user, "Session", "Asked for help with a secure screen", v.device, v.deviceId, clientAddress(req));
    }
    send(res, 204);
  },
  // The picture of a permission prompt, from memory: for the device's owner while they can approve it, and for the
  // Administrative session in control. Nobody else, whoever manages the device.
  "GET /api/devices/:id/prompt/:prompt": async (req, res, params) => {
    const d = load();
    const token = session(req);
    const you = identity(token, d);
    const prompt = uacLink(params.id!)?.prompt;
    const host = hosts.get(params.id!), viewer = host?.viewer;
    const inSession = !!host && !!viewer && !!token && viewer.token === token && !!permitted(host, viewer) && administrative(viewer);
    if (!you || (!inSession && !owns(d, you.id, params.id!))) throw denied();
    if (!prompt || prompt.id !== params.prompt || !prompt.picture.length || (!inSession && prompt.kind !== "consent")) throw new HttpError(404, "That prompt is no longer open.");
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": prompt.picture.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(prompt.picture);
  },
  // The picture of the lock screen, from memory: only for the Administrative session in control. Not for the device's
  // owner otherwise, since only a session can use it.
  "GET /api/devices/:id/lock-screen/:lock": async (req, res, params) => {
    const token = session(req);
    const host = hosts.get(params.id!), viewer = host?.viewer;
    if (!host || !viewer || !token || viewer.token !== token || viewer.pending || !permitted(host, viewer) || !administrative(viewer)) throw denied();
    const lock = uacLink(params.id!)?.lock;
    if (!lock || lock.id !== params.lock) throw new HttpError(404, "The computer isn't showing that lock screen any more.");
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": lock.picture.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(lock.picture);
  },
  // The owner's Yes or No to a permission prompt. The helper presses the button itself and says what came of it.
  "POST /api/devices/:id/prompt": async (req, res, params) => {
    const body = await jsonBody<{ id?: unknown; approve?: unknown }>(req);
    const d = load();
    const token = session(req);
    const you = identity(token, d);
    const device = d.devices.find(x => x.id === params.id);
    if (!d.owner || !you || !device || !owns(d, you.id, device.id)) throw denied();
    requireStepUp(d, token);
    if (typeof body?.id !== "string" || !/^[0-9a-f]{32}$/.test(body.id) || typeof body.approve !== "boolean") throw new HttpError(400, "Say which prompt to answer, and how.");
    const link = uacLink(device.id);
    if (link?.prompt?.id === body.id && link.prompt.kind !== "consent") throw new HttpError(409, "This prompt can only be answered in an Administrative session.");
    // Nobody approves what they couldn't see. Denying is always safe.
    if (body.approve && link?.prompt?.id === body.id && !link.prompt.picture.length) throw new HttpError(409, "There is no picture of this prompt, so it can't be approved from here. Decline it, or answer it in an Administrative session.");
    const answer = link?.answer(body.id, body.approve);
    if (!answer) throw new HttpError(409, answering.has(body.id) ? "Someone is already answering this prompt." : "That prompt is no longer open.");
    answering.set(body.id, you.name);
    const log = (text: string) => activity(d.owner!.id, you.name, "Device", text, device.name, device.id, clientAddress(req));
    try {
      const outcome = await answer;
      if (outcome === (body.approve ? "yes" : "no")) {
        log(body.approve ? "Approved a Windows permission prompt" : "Declined a Windows permission prompt");
        return send(res, 204);
      }
      log(`Tried to ${body.approve ? "approve" : "decline"} a Windows permission prompt`);
      throw new HttpError(409, outcome === "refused" ? "Remote couldn't press the button. Answer the prompt in an Administrative session."
        : outcome === "lost" ? "The device didn't confirm the answer. Check whether the prompt is still open." : "The prompt closed before it was answered.");
    } finally { answering.delete(body.id); }
  },
  // The owner enters the code the helper showed on the computer, so this server knows it talks to that helper.
  "POST /api/devices/:id/permission-prompts": async (req, res, params) => {
    const body = await jsonBody<{ code?: unknown }>(req);
    const d = load();
    const token = session(req);
    const you = identity(token, d);
    const device = d.devices.find(x => x.id === params.id);
    if (!d.owner || !you || !device || !owns(d, you.id, device.id)) throw denied();
    requireStepUp(d, token);
    const result = uacEnroll(device.id, readCode(body?.code));
    if (result === "none") throw new HttpError(409, "This device isn't waiting for a code. Turn the setting off and on again in Remote Connect.");
    if (result === "wrong") throw new HttpError(400, "That code doesn't match. Check it on the computer.");
    activity(d.owner.id, you.name, "Device", "Turned on remote answers to Windows permission prompts", device.name, device.id, clientAddress(req));
    send(res, 204);
  },
  "POST /api/sessions/:id/approve": async (req, res, params) => {
    const d = load();
    const you = identity(session(req), d);
    const { host, v } = findSession(params.id) ?? {};
    if (!d.owner || !you || (v && !manages(d, you.id, v.deviceId))) throw denied();
    if (!host || !v?.pending || v.pending.local) throw new HttpError(404, "That request is no longer waiting.");
    // Checked again now: access may have changed while the request waited.
    check(d, host, v, idleLimit(d));
    if (!live(host, v) || !v.pending) throw new HttpError(409, "That request ended before it was approved.");
    v.approved = v.access;
    const label = memberLabel(d, identity(v.token, d)!.id);
    activity(d.owner.id, you.name, "User", `Approved ${label} with ${LEVEL[v.access]} access`, v.device, v.deviceId, clientAddress(req));
    resolve("approval:" + v.id, "completed", you.name);
    proceed(host, v, v.pending.codec, v.pending.options, v.pending.displayId);
    send(res, 204);
  },
};

/** The routes here that administer the server. Everyone signed in may call the rest: each checks its device. */
export const serverRoutes = new Set([...Object.keys(pairingRoutes), "PUT /api/settings"]);
