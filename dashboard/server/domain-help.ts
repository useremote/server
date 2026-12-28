// What to do about an address that can't be used, and how to get one (docs/configuration.md#your-own-domain). The app
// shows these steps and the command prints them, so both say the same. Checked on 2026-12-27 against:
// - https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/
// - https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/ and https://developers.cloudflare.com/network/websockets/
import type { Problem } from "./domain-check.ts";

/** `copy` is something to paste, `open` a page to open. */
export type Step = { text: string; copy?: string; open?: string };
export type Help = { title: string; steps: Step[] };
export type About = { origin: string; by: string; port: number };

const CLOUDFLARE = "https://dash.cloudflare.com/";
const target = (port: number) => `http://localhost:${port}`;
const AGAIN: Step = { text: "Come back here and choose Check again." };

export function helpFor(problem: Problem, l: About): Help {
  const name = new URL(l.origin).host;
  const help = (...steps: Step[]): Help => ({ title: `Get ${name} working`, steps: [...steps, AGAIN] });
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
export function awayHelp(port: number): Help[] {
  return [
    { title: "With Cloudflare, at your own domain", steps: [
      { text: "In Cloudflare, open Networking, then Tunnels, and create a tunnel. Follow its steps on this computer.", open: CLOUDFLARE },
      { text: "Open Routes, choose Add route and Published application, and enter this as the service URL. Anyone on the internet can then see the sign-in page.", copy: target(port) },
    ] },
  ];
}

export const helpLines = (h: Help): string[] => [`${h.title}:`, ...h.steps.flatMap((s, i) => [`  ${i + 1}. ${s.text}`, ...[s.copy, s.open].filter((v) => v !== undefined).map((v) => `     ${v}`)])];
