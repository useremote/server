/** The parts of window.location used here. */
type Place = Record<"protocol" | "hostname" | "port" | "pathname" | "search" | "hash", string> & { replace(url: string): void };

/**
 * On this computer the same port also answers https (server/one-port.ts). A page opened at http://localhost moves there,
 * but only when this browser accepts the certificate: nobody is sent to a warning. The path, and a setup code after the
 * #, come along. False when the page stays.
 */
export async function moveToHttps(place: Place, look: typeof fetch = fetch): Promise<boolean> {
  if (place.protocol !== "http:" || place.hostname !== "localhost") return false;
  // The port is empty when it is the usual one for http. For https that means another port, and another program.
  const secure = new URL(`https://localhost:${place.port || 80}`).origin;
  try {
    await look(secure + "/", { method: "HEAD", mode: "no-cors", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(1500) });
  } catch {
    return false;
  }
  place.replace(secure + place.pathname + place.search + place.hash);
  return true;
}
