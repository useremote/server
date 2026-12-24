import type { SignInMethods } from "./types";

/**
 * Whether this page can use passkeys and security keys at all. The browser needs a secure connection and a name rather
 * than a numeric address. The server says when its own setup rules them out, such as a certificate it made itself.
 */
export function passkeysUsable(methods?: SignInMethods) {
  if (!window.isSecureContext || !window.PublicKeyCredential) return false;
  const host = location.hostname;
  if (/^\d+(\.\d+){3}$/.test(host) || host.startsWith("[")) return false;
  return methods?.passkeysWork !== false;
}
