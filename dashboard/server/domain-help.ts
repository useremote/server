// What to do about an address that can't be used, and how to get one (docs/configuration.md#your-own-domain). The app
// shows these steps and the command prints them, so both say the same. Checked on 2026-12-27 against:
// - https://tailscale.com/kb/1242/tailscale-serve and https://tailscale.com/kb/1153/enabling-https
// - https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/
// - https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/ and https://developers.cloudflare.com/network/websockets/
import type { Problem } from "./domain-check.ts";

/** `copy` is something to paste, `open` a page to open. */
export type Step = { text: string; copy?: string; open?: string };
export type Help = { title: string; steps: Step[] };
/** One of the ways to get an address. `name` is short enough for a tab. */
export type Way = Help & { name: string };
export type About = { origin: string; by: string; port: number; /** A free https port for Tailscale. */ serve?: number };

const TAILSCALE_DNS = "https://console.tailscale.com/admin/dns", CLOUDFLARE = "https://dash.cloudflare.com/";
const terminal = process.platform === "win32" ? "open Terminal from the Start menu" : "open a terminal";
const target = (port: number) => `http://localhost:${port}`;
const PUBLIC_NAME = "Tailscale then puts this computer's name on a public list, so the name shouldn't say anything private.";
const AGAIN: Step = { text: "Come back here and choose Check again." };

const isTailscale = (l: { origin: string; by: string }) => l.by.startsWith("Tailscale") || new URL(l.origin).hostname.endsWith(".ts.net");

/** `tailscale serve` for this server. A port that is in use is left alone, as serving on it replaces what is there. */
export const serveCommand = (port: number, serve = 443) => `tailscale serve --bg ${serve === 443 ? "" : `--https=${serve} `}${port}`;
const serveSteps = (port: number, serve?: number): Step[] => [
  { text: `On this computer, ${terminal}, paste this and press Enter.`, copy: serveCommand(port, serve) },
  { text: `If it shows a web link, open it and turn on HTTPS. ${PUBLIC_NAME}` },
];

export function helpFor(problem: Problem, l: About): Help {
  const name = new URL(l.origin).host;
  const help = (...steps: Step[]): Help => ({ title: `Get ${name} working`, steps: [...steps, AGAIN] });
  if (isTailscale(l)) {
    if (problem === "http") return { title: "Let Tailscale open it securely", steps: [...serveSteps(l.port, l.serve), { text: "Come back here and choose Check again. The new address shows up in the list." }] };
    if (problem === "certificate") return help(
      { text: "Open the DNS page of your Tailscale settings and sign in.", open: TAILSCALE_DNS },
      { text: `Turn on MagicDNS if it's off. Then choose Enable HTTPS under HTTPS Certificates. ${PUBLIC_NAME}` },
      { text: "Wait a minute. The first secure connection takes a little longer." });
    if (problem === "name" || problem === "silent") return help({ text: "Open Tailscale on this computer and check that it's connected and that this computer is online." });
    return help({ text: "Open Tailscale on this computer and check that it's connected." }, { text: `Then ${terminal} and check what Tailscale opens. It should be ${target(l.port)}.`, copy: "tailscale serve status" });
  }
  if (l.by.startsWith("Cloudflare")) {
    const routes = "Choose your tunnel and open Routes.";
    if (problem === "certificate" || problem === "http") return help(
      { text: "Cloudflare's free certificate covers one word before your domain, as in remote.example.com. A longer name, such as pc.remote.example.com, needs a paid certificate.", open: CLOUDFLARE },
      { text: "Give the tunnel a shorter name, or wait a while if you added your domain to Cloudflare today." });
    if (problem === "name") return help({ text: `In Cloudflare, open Networking, then Tunnels. ${routes} ${name} should be listed there.`, open: CLOUDFLARE });
    if (problem === "sockets") return help({ text: "In Cloudflare, open your domain, then Network, and turn on WebSockets.", open: CLOUDFLARE });
    return help(
      { text: "In Cloudflare, open Networking, then Tunnels. Your tunnel should say Healthy. If it doesn't, start cloudflared on this computer.", open: CLOUDFLARE },
      { text: `${routes} The service URL of ${name} should be this.`, copy: target(l.port) });
  }
  switch (problem) {
    case "name": return help({ text: "Check that this computer is online." }, { text: `Add ${name} where you manage your domain, and point it at your tunnel or proxy.` });
    case "http": case "certificate": return help({ text: `Turn on HTTPS for ${name} in your tunnel or proxy, with a certificate that browsers accept.` });
    case "sockets": return help({ text: `Let WebSockets through for ${name} in your tunnel or proxy.` });
    default: return help({ text: "Check that this computer is online, and that your tunnel or proxy is running." }, { text: `Point ${name} at this address, with every path.`, copy: target(l.port) });
  }
}

/** The ways to open the dashboard away from home. */
export function awayHelp(port: number): Way[] {
  return [
    { name: "Tailscale", title: "With Tailscale, for your own devices", steps: [
      { text: "Install Tailscale on this computer and on each device you want to use. Sign in to the same account on all of them.", open: "https://tailscale.com/download" },
      ...serveSteps(port),
    ] },
    { name: "Cloudflare", title: "With Cloudflare, at your own domain", steps: [
      { text: "In Cloudflare, open Networking, then Tunnels, and create a tunnel. Follow its steps on this computer.", open: CLOUDFLARE },
      { text: "Open Routes, choose Add route and Published application, and enter this as the service URL. Anyone on the internet can then see the sign-in page.", copy: target(port) },
    ] },
  ];
}

export const helpLines = (h: Help): string[] => [`${h.title}:`, ...h.steps.flatMap((s, i) => [`  ${i + 1}. ${s.text}`, ...[s.copy, s.open].filter((v) => v !== undefined).map((v) => `     ${v}`)])];
