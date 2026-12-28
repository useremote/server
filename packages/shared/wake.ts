// Wake-on-LAN, shared by the dashboard server (server/wake.ts) and its pages (components/device-wake.tsx).
//
// A magic packet is 6 bytes of 0xFF followed by the target's MAC address 16 times: 102 bytes. It is sent as a UDP
// broadcast, so it only reaches computers on the sender's own network. The host app builds the same packet in
// Remote Connect's src/wake.rs, and both are tested against the same bytes.

/** What Windows says about the adapter's "Wake on Magic Packet" setting. Unknown when it couldn't be read. */
export type WakeSupport = "enabled" | "disabled" | "unsupported" | "unknown";
export type WakeMedia = "wired" | "wifi" | "other";

/** One network adapter a host reported, as the dashboard keeps it. */
export interface WakeAdapter {
  /** Lower case, colon separated: aa:bb:cc:dd:ee:ff. */
  mac: string;
  media: WakeMedia;
  ipv4: string;
  prefix: number;
  /** The subnet-directed broadcast address, computed here from ipv4 and prefix, never taken from the host. */
  broadcast: string;
  magic: WakeSupport;
  /** Whether Windows lists the adapter as allowed to wake the computer (powercfg wake_armed). Null when unknown. */
  armed: boolean | null;
}

/** What the dashboard keeps about one computer's wake setup. Owner-only. */
export interface WakeInfo {
  adapters: WakeAdapter[];
  /** Windows Fast Startup. When on, a shut-down computer is partly hibernated and many adapters won't wake it. */
  fastStartup: boolean | null;
  /** When the host last reported this, ISO 8601. */
  updatedAt: string;
}

/** Adapters a host reports, and MAC addresses in one wake request (the best ranked first). wake.rs checks both. */
export const WAKE_MAX_ADAPTERS = 8;
export const WAKE_MAX_MACS = 4;
export const MAGIC_PACKET_BYTES = 102;
/** The ports magic packets are sent to: discard (9) and echo (7). */
export const WAKE_PORTS = [9, 7] as const;

/**
 * Accepts aa:bb:cc:dd:ee:ff, AA-BB-CC-DD-EE-FF or aabbccddeeff, and returns the canonical form. Refuses the zero
 * address, broadcast and multicast addresses: none of them is a network adapter.
 */
export function normalizeMac(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 17) return;
  const hex = /^[0-9a-f]{2}([:-]?)[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}$/i.test(value) ? value.replace(/[:-]/g, "").toLowerCase() : "";
  if (hex.length !== 12 || hex === "000000000000") return;
  if (parseInt(hex.slice(0, 2), 16) & 1) return; // multicast and broadcast
  return hex.match(/../g)!.join(":");
}

/** The address as a 32-bit number, or undefined unless it is four plain decimal octets. */
export function parseIpv4(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 15) return;
  const parts = value.split(".");
  if (parts.length !== 4 || !parts.every(p => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255)) return;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

export const formatIpv4 = (n: number) => [24, 16, 8, 0].map(s => (n >>> s) & 255).join(".");

/** Prefixes with a broadcast address and room for more than two computers. */
export const validPrefix = (prefix: unknown): prefix is number => Number.isInteger(prefix) && (prefix as number) >= 1 && (prefix as number) <= 30;

const mask = (prefix: number) => (0xffffffff << (32 - prefix)) >>> 0;

/** The subnet-directed broadcast address of ipv4/prefix. Undefined for loopback, link-local, multicast and bad prefixes. */
export function broadcastAddress(ipv4: string, prefix: number): string | undefined {
  const ip = parseIpv4(ipv4);
  if (ip === undefined || !validPrefix(prefix)) return;
  const first = ip >>> 24;
  if (first === 0 || first === 127 || first >= 224 || (ip >>> 16) === 0xa9fe) return;
  return formatIpv4((ip | ~mask(prefix)) >>> 0);
}

/** Whether two addresses are on the same IPv4 network: same prefix, same network bits. */
export function sameSubnet(a: { ipv4: string; prefix: number }, b: { ipv4: string; prefix: number }) {
  const x = parseIpv4(a.ipv4), y = parseIpv4(b.ipv4);
  if (x === undefined || y === undefined || a.prefix !== b.prefix || !validPrefix(a.prefix)) return false;
  const m = mask(a.prefix);
  return ((x & m) >>> 0) === ((y & m) >>> 0);
}

/** The 102-byte magic packet for a MAC address. */
export function magicPacket(mac: string): Uint8Array {
  const canonical = normalizeMac(mac);
  if (!canonical) throw new Error("Invalid MAC address.");
  const bytes = canonical.split(":").map(h => parseInt(h, 16));
  const packet = new Uint8Array(MAGIC_PACKET_BYTES).fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) packet.set(bytes, 6 + i * 6);
  return packet;
}

/** Shown when the dashboard can't wake a computer, and in the wake dialog. Plain text, one line each. */
export const WAKE_REQUIREMENTS = [
  "The computer’s startup settings (BIOS or UEFI) let the network turn it on. Look for Wake on LAN, Power On by PCI-E or Resume by LAN.",
  "Windows lets the network adapter wake the computer. In Device Manager, open the adapter: allow it to wake the computer under Power Management, and turn on Wake on Magic Packet under Advanced.",
  "The computer is asleep or hibernating, or Windows Fast Startup is off. With Fast Startup on, many computers can’t be woken after a shutdown.",
  "The computer is connected by a network cable. Waking over Wi-Fi rarely works.",
  "Another computer with Remote Connect is online in the same home or office network, with “Wake other computers on this network” turned on. It sends the wake signal, because one from the internet doesn’t get through.",
] as const;
