// Wake-on-LAN for paired computers that are offline. For whoever manages the device with Control.
//
// A magic packet is a UDP broadcast, so it has to come from the sleeping computer's own network. The dashboard is
// usually somewhere else, so it asks another computer to send it: a relay. A request needs, in order:
// - the person's own sign-in session, and that they manage the target and can control it (access.ts); nobody else sees a
//   computer's network details either;
// - a target that is offline now;
// - network details that computer reported while it was online: its adapters' MAC addresses, IPv4 networks and what
//   Windows says about wake. They are kept with the device and removed when the computer stops sharing them;
// - another computer the same person manages, online now, on the same IPv4 network (same address prefix and network bits), with its
//   own local opt-in "Wake other computers on this network" on and outside its emergency lock;
// - at most a few requests per computer, and a few more for the dashboard, in ten minutes;
// - room in the activity journal: the request is recorded before anything is sent.
// The relay checks again (Remote Connect's src/wake.rs): its opt-in, its lock, the request's id and lifetime, the MAC
// address, that the broadcast address is one of its own networks', and its own rate limit. It answers whether it sent
// the packet. Nothing confirms the computer woke: it shows as online once it has started and connected.
//
// REMOTE_WAKE_DIRECT=1 lets this server send the packet itself when no relay is available. Use it only when the
// dashboard runs on the same network as the computers: broadcasts don't cross routers. It sends only to the broadcast
// address of one of this server's own IPv4 networks, so a computer's report can't aim packets anywhere else.
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import {
  broadcastAddress, magicPacket, normalizeMac, sameSubnet, validPrefix, WAKE_MAX_ADAPTERS, WAKE_MAX_MACS, WAKE_PORTS,
  type WakeAdapter, type WakeInfo, type WakeMedia, type WakeSupport,
} from "@remote/shared/wake";
import { HttpError, jsonBody, send, type Routes } from "./http.ts";
import { load, update, type AuthData, type PairedDevice } from "./store.ts";
import { manages } from "./access.ts";
import { connectedHost, type Host } from "./host-state.ts";
import { deviceManager } from "./power.ts";
import { activity, clientAddress, powerRequested } from "./activity.ts";
import { testValue } from "./testing.ts";

/** How long a relay may act on a request, and how long to wait for its answer. */
const REQUEST_MS = 10_000;
const ANSWER_MS = Number(testValue("WAKE_ANSWER_MS")) || REQUEST_MS;
const PER_DEVICE = 4;
const PER_DASHBOARD = 20;
const WINDOW_MS = 600_000;

type Answer = { result: "sent"; packets: number } | { result: "refused"; reason: string } | { result: "timeout" } | { result: "disconnected" };
type Pending = { id: string; finish: (answer: Answer) => void };
export type WakeState = { relay: boolean; adapters: WakeAdapter[]; pending?: Pending };

const recent = new Map<string, number[]>(); // request times by device id, and "" for all of them
/** What was last saved for each device and when, so an unchanged report doesn't rewrite the account file. */
const saved = new Map<string, { key: string; at: number }>();
/**
 * A changed adapter list is written at most this often per computer, so adapters that come and go (a dock, Wi-Fi,
 * a VPN) don't rewrite the account file at every report: the latest list (also an empty one, which clears them) is
 * written at the first report after that. The first details, and their removal when the computer stops sharing them,
 * are written at once.
 */
const SETTLE_MS = Number(testValue("WAKE_SETTLE_MS")) || 5 * 60_000;

/** Whether this server may send magic packets itself. Read at each request so tests can change it. */
const direct = () => process.env.REMOTE_WAKE_DIRECT === "1";

const SUPPORT: readonly WakeSupport[] = ["enabled", "disabled", "unsupported", "unknown"];
const MEDIA: readonly WakeMedia[] = ["wired", "wifi", "other"];

/**
 * A health report's `wake` field. Undefined when the host doesn't share network details. `adapters` is null while
 * the host is still asking Windows, so details from an earlier report are kept.
 */
export function readWakeReport(value: unknown): { relay: boolean; adapters: WakeAdapter[] | null; fastStartup: boolean | null } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const w = value as { relay?: unknown; adapters?: unknown; fastStartup?: unknown };
  const relay = w.relay === true;
  const fastStartup = typeof w.fastStartup === "boolean" ? w.fastStartup : null;
  // Still asking Windows, or a list this dashboard can't use: what it knew from earlier reports is kept.
  if (w.adapters === null || !Array.isArray(w.adapters) || w.adapters.length > WAKE_MAX_ADAPTERS) return { relay, adapters: null, fastStartup };
  const adapters: WakeAdapter[] = [];
  for (const raw of w.adapters as Record<string, unknown>[]) {
    const mac = normalizeMac(raw?.mac);
    const ipv4 = typeof raw?.ipv4 === "string" ? raw.ipv4 : "";
    const prefix = raw?.prefix;
    const broadcast = validPrefix(prefix) ? broadcastAddress(ipv4, prefix) : undefined;
    // A malformed adapter is left out, not trusted in part. The broadcast address is always worked out here.
    if (!mac || !broadcast || !validPrefix(prefix) || adapters.some(a => a.mac === mac)) continue;
    adapters.push({
      mac, ipv4, prefix, broadcast,
      media: MEDIA.includes(raw.media as WakeMedia) ? raw.media as WakeMedia : "other",
      magic: SUPPORT.includes(raw.magic as WakeSupport) ? raw.magic as WakeSupport : "unknown",
      armed: typeof raw.armed === "boolean" ? raw.armed : null,
    });
  }
  return { relay, adapters, fastStartup };
}

/** Compares by content: the order adapters are listed in isn't a change. */
const wakeKey = (info: Omit<WakeInfo, "updatedAt"> | undefined) =>
  info ? JSON.stringify({ adapters: [...info.adapters].sort((a, b) => a.mac.localeCompare(b.mac)), fastStartup: info.fastStartup }) : "";

/**
 * Keeps a computer's network details with its device, or removes them (`undefined`). Retried at the next report if
 * the file is busy. Changes to the list are written at most once per SETTLE_MS (see there), unless `immediate`.
 */
function remember(deviceId: string, credentialHash: string, info: Omit<WakeInfo, "updatedAt"> | undefined, immediate = false) {
  const key = wakeKey(info);
  const last = saved.get(deviceId);
  if (last?.key === key) return;
  const now = Date.now();
  try {
    const stored = load().devices.find(d => d.id === deviceId && d.credentialHash === credentialHash);
    if (!stored) return;
    const current = wakeKey(stored.wake);
    if (current !== key) {
      // The first details, and removal when sharing stops, go at once; other changes wait for the list to settle.
      if (!immediate && current && last && now - last.at < SETTLE_MS) return;
      update(d => {
        const dev = d.devices.find(x => x.id === deviceId && x.credentialHash === credentialHash);
        if (!dev) return;
        if (info) dev.wake = { ...info, updatedAt: new Date(now).toISOString() };
        else delete dev.wake;
      });
    }
    saved.set(deviceId, { key, at: current !== key ? now : last?.at ?? 0 });
  } catch { /* busy or unreadable: the next health report tries again */ }
}

export function wakeHealth(deviceId: string, link: Host, report: ReturnType<typeof readWakeReport>) {
  link.wake.relay = report?.relay ?? false;
  if (report?.adapters) link.wake.adapters = report.adapters;
  else if (!report) link.wake.adapters = [];
  // Null adapters means Windows is still looking. An empty list clears the saved details.
  if (!report) remember(deviceId, link.credentialHash, undefined, true);
  else if (report.adapters) remember(deviceId, link.credentialHash, report.adapters.length ? { adapters: report.adapters, fastStartup: report.fastStartup } : undefined);
}

export function wakeMessage(wake: WakeState, m: { id?: unknown; result?: unknown; reason?: unknown; packets?: unknown }) {
  const pending = wake.pending;
  if (pending && m.id === pending.id) {
    if (m.result === "sent" && Number.isSafeInteger(m.packets) && (m.packets as number) > 0) pending.finish({ result: "sent", packets: m.packets as number });
    else if (m.result === "refused") pending.finish({ result: "refused", reason: reasonText(m.reason) });
  }
}

const reasonText = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 120 && !/[\u0000-\u001f]/.test(value) ? value.trim() : "No reason given.";

/** Wired adapters first: few Wi-Fi adapters can wake a computer. Then those Windows says can. */
const rank = (a: WakeAdapter) => (a.media === "wired" ? 0 : a.media === "other" ? 1 : 2) * 4 + (a.magic === "enabled" ? 0 : a.magic === "unknown" ? 1 : 2);

type Plan = { relay: { id: string; name: string; link: Host }; broadcast: string; macs: string[] };

/** Online relays this person manages on one of the target's networks, best first. Never the target itself. */
export function relaysFor(d: AuthData, target: PairedDevice, person: string): Plan[] {
  const adapters = [...(target.wake?.adapters ?? [])].sort((a, b) => rank(a) - rank(b));
  const plans: Plan[] = [];
  for (const dev of [...d.devices].sort((a, b) => a.name.localeCompare(b.name))) {
    const link = connectedHost(dev);
    if (dev.id === target.id || !link?.wake.relay || !manages(d, person, dev.id)) continue;
    const network = adapters.find(a => link.wake.adapters.some(own => sameSubnet(own, a)));
    if (!network) continue;
    // Every adapter of the target on that network, the best ranked first and as many as a relay accepts: a computer
    // with cable and Wi-Fi on one network gets both.
    const macs = adapters.filter(a => sameSubnet(a, network)).map(a => a.mac).slice(0, WAKE_MAX_MACS);
    plans.push({ relay: { id: dev.id, name: dev.name, link }, broadcast: network.broadcast, macs });
  }
  return plans;
}

/** Things on the target itself that are known to stop it waking. Shown, but never block a request. */
function warnings(info: WakeInfo | undefined): string[] {
  if (!info) return [];
  const out: string[] = [];
  const wired = info.adapters.filter(a => a.media === "wired");
  if (!wired.length) out.push("This computer reported only Wi-Fi or other adapters. Few of them can wake a computer.");
  for (const a of info.adapters) {
    if (a.magic === "disabled") out.push(`Wake on Magic Packet is off for the adapter ${a.mac} in Windows.`);
    if (a.magic === "unsupported") out.push(`Windows says the adapter ${a.mac} can't wake on a magic packet.`);
    if (a.armed === false) out.push(`Windows doesn't allow the adapter ${a.mac} to wake the computer.`);
  }
  if (info.fastStartup) out.push("Fast Startup is on. After Shut down, many adapters can't wake the computer: use Sleep, or turn Fast Startup off.");
  return out;
}

/** This server's own IPv4 networks. Tests list theirs in REMOTE_TEST_WAKE_INTERFACES, as "192.168.1.2/24,...". */
function ownNetworks(): { ipv4: string; prefix: number }[] {
  const test = testValue("WAKE_INTERFACES");
  if (test !== undefined) return test.split(",").filter(Boolean).map(x => ({ ipv4: x.split("/")[0]!, prefix: Number(x.split("/")[1]) }));
  return Object.values(networkInterfaces()).flat().flatMap(i =>
    i && i.family === "IPv4" && !i.internal && i.cidr ? [{ ipv4: i.address, prefix: Number(i.cidr.split("/")[1]) }] : []);
}

/** In direct mode, the target's best adapter on a network this server is on itself, or undefined. */
function directAdapter(target: PairedDevice): WakeAdapter | undefined {
  if (!direct()) return;
  const own = ownNetworks().filter(o => validPrefix(o.prefix));
  return [...(target.wake?.adapters ?? [])].sort((a, b) => rank(a) - rank(b))
    .find(a => own.some(o => sameSubnet(o, a) && broadcastAddress(o.ipv4, o.prefix) === a.broadcast));
}

/** Why the computer can't be woken now, or undefined when it can be asked. */
function blocked(d: AuthData, target: PairedDevice, plans: Plan[], person: string): string | undefined {
  if (connectedHost(target)) return `${target.name} is already online.`;
  if (!target.wake?.adapters.length)
    return `Remote doesn’t know how to reach ${target.name} while it’s off. Turn it on once with an up-to-date Remote Connect and Share system details on.`;
  if (plans.length || directAdapter(target)) return;
  const relays = d.devices.filter(x => x.id !== target.id && connectedHost(x)?.wake.relay && manages(d, person, x.id));
  return relays.length
    ? `No computer that can wake others is on ${target.name}’s network. ${relays.map(r => r.name).join(", ")} can wake computers, but on a different network.`
    : `No computer on ${target.name}’s network can wake it. Turn on “Wake other computers on this network” in Remote Connect on a computer there that stays on.`;
}

const pick = (info: WakeInfo | undefined) => info && {
  adapters: info.adapters.map(({ mac, media, ipv4, prefix, magic, armed }) => ({ mac, media, network: `${ipv4}/${prefix}`, magic, armed })),
  fastStartup: info.fastStartup, updatedAt: info.updatedAt,
};

function recentTimes(key: string, now: number) {
  const kept = (recent.get(key) ?? []).filter(t => t > now - WINDOW_MS);
  if (kept.length) recent.set(key, kept); else recent.delete(key);
  return kept;
}

/** Asks a relay to send the packet and waits for its answer. */
function ask(link: Host, target: PairedDevice, broadcast: string, macs: string[]): Promise<Answer> {
  const id = randomBytes(16).toString("hex");
  return new Promise(resolve => {
    const timer = setTimeout(() => finish({ result: "timeout" }), ANSWER_MS);
    function finish(answer: Answer) {
      if (link.wake.pending?.id !== id) return;
      clearTimeout(timer);
      delete link.wake.pending;
      resolve(answer);
    }
    link.wake.pending = { id, finish };
    try {
      link.socket.send(JSON.stringify({ op: "wake", id, target: target.id, name: target.name, macs, broadcast,
        expiresAt: Date.now() + REQUEST_MS, ttlMs: REQUEST_MS }), err => { if (err) finish({ result: "disconnected" }); });
    } catch {
      finish({ result: "disconnected" });
    }
  });
}

/**
 * Sends one magic packet per MAC address to each address and port. Used by REMOTE_WAKE_DIRECT and its tests.
 * Resolves with the number of datagrams sent.
 */
export async function sendMagicPackets(macs: string[], destinations: { address: string; port: number }[]): Promise<number> {
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.bind(0, () => { socket.off("error", reject); resolve(); }); });
    socket.setBroadcast(true);
    let sent = 0;
    for (const mac of macs) {
      const packet = magicPacket(mac);
      for (const { address, port } of destinations) {
        await new Promise<void>((resolve, reject) => socket.send(packet, port, address, e => (e ? reject(e) : resolve())));
        sent++;
      }
    }
    return sent;
  } finally {
    socket.close();
  }
}

/** Where direct mode sends: the subnet's broadcast address on ports 9 and 7. Tests point it at a local socket. */
function directDestinations(broadcast: string) {
  const test = /^127\.0\.0\.1:(\d{1,5})$/.exec(testValue("WAKE_DIRECT_TO") ?? "");
  if (test) return [{ address: "127.0.0.1", port: Number(test[1]) }];
  return WAKE_PORTS.map(port => ({ address: broadcast, port }));
}

export const wakeRoutes: Routes = {
  // What the Wake dialog shows: whether it can be asked now, through which relay, and what may stop it working.
  "GET /api/devices/:id/wake": async (req, res, params) => {
    const { d, person } = deviceManager(req, params.id);
    const target = d.devices.find(x => x.id === params.id)!;
    const plans = connectedHost(target) ? [] : relaysFor(d, target, person.id);
    const reason = blocked(d, target, plans, person.id);
    send(res, 200, {
      available: !reason, ...(reason ? { reason } : {}), online: !!connectedHost(target),
      relays: plans.map(p => ({ id: p.relay.id, name: p.relay.name })), direct: !plans.length && !!directAdapter(target),
      info: pick(target.wake) ?? null, warnings: warnings(target.wake),
    });
  },
  // Sends the magic packet through a relay, or from this server in direct mode, and reports who sent it.
  "POST /api/devices/:id/wake": async (req, res, params) => {
    const body = await jsonBody<{ confirm: boolean }>(req);
    const { d, person, journal } = deviceManager(req, params.id);
    const ip = clientAddress(req);
    const target = d.devices.find(x => x.id === params.id)!;
    const audit = (message: string) => activity(journal, person.name, "Power", message, target.name, target.id, ip, person.id);
    const refuse = (status: number, message: string): never => {
      audit(`Wake request refused: ${message}`);
      throw new HttpError(status, message);
    };
    if (body.confirm !== true) return refuse(400, "Confirm the request in the dialog first.");
    const plans = connectedHost(target) ? [] : relaysFor(d, target, person.id);
    const reason = blocked(d, target, plans, person.id);
    if (reason) return refuse(409, reason);
    const plan = plans.find(p => !p.relay.link.wake.pending);
    if (plans.length && !plan) return refuse(409, "The relay is busy with another wake request. Try again in a few seconds.");
    const now = Date.now();
    if (recentTimes(target.id, now).length >= PER_DEVICE) return refuse(429, `Too many wake requests for ${target.name}. Wait ten minutes.`);
    if (recentTimes("", now).length >= PER_DASHBOARD) return refuse(429, "Too many wake requests. Wait ten minutes.");
    try { powerRequested(journal, person.name, plan ? `Wake through ${plan.relay.name}` : "Wake from the dashboard server", target.name, target.id, ip); }
    catch { throw new HttpError(503, "The activity log is unavailable. The request was not sent."); }
    recent.set(target.id, [...recentTimes(target.id, now), now]);
    recent.set("", [...recentTimes("", now), now]);
    const sentAt = new Date().toISOString();

    if (!plan) {
      // Direct mode, only when no relay is on the computer's network.
      const adapters = [...target.wake!.adapters].sort((a, b) => rank(a) - rank(b));
      const network = directAdapter(target);
      if (!network) {
        audit("Wake request refused: the dashboard server isn't on this computer's network");
        throw new HttpError(409, `The computer running Remote Server isn’t on ${target.name}’s network, so it can’t wake it.`);
      }
      const macs = adapters.filter(a => sameSubnet(a, network)).map(a => a.mac).slice(0, WAKE_MAX_MACS);
      try {
        const packets = await sendMagicPackets(macs, directDestinations(network.broadcast));
        audit(`Wake packet sent by the dashboard server to ${network.broadcast}`);
        return send(res, 200, { result: "sent", via: "direct", relay: null, packets, broadcast: network.broadcast, sentAt });
      } catch {
        audit("Wake packet could not be sent by the dashboard server");
        throw new HttpError(502, "The computer running Remote Server couldn't send the wake signal.");
      }
    }

    const answer = await ask(plan.relay.link, target, plan.broadcast, plan.macs);
    const relay = { id: plan.relay.id, name: plan.relay.name };
    switch (answer.result) {
      case "sent":
        audit(`Wake packet sent by ${relay.name} to ${plan.broadcast}`);
        return send(res, 200, { result: "sent", via: "relay", relay, packets: answer.packets, broadcast: plan.broadcast, sentAt });
      case "refused":
        audit(`Wake refused by ${relay.name}: ${answer.reason}`);
        throw new HttpError(409, `${relay.name} refused: ${answer.reason}`);
      case "timeout":
        audit(`Wake not answered by ${relay.name}`);
        throw new HttpError(504, `${relay.name} didn’t answer in time. The wake signal may not have been sent.`);
      case "disconnected":
        audit(`Wake not answered: ${relay.name} disconnected`);
        throw new HttpError(502, `${relay.name} disconnected before it answered.`);
    }
  },
};
