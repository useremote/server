// Short-lived sign-in state (passkey challenges, the code step after a password, authenticator setup),
// kept in memory and tied to one browser by the __Host-remote_ceremony cookie.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { config } from "./config.ts";
import { HttpError, cookie, cookies } from "./http.ts";
import { load, requireRevision, type Owner } from "./store.ts";

export interface Pending {
  kind: "login" | "reverify" | "first" | "add" | "code" | "totp-setup" | "register";
  /** Re-verification belongs to one existing owner session. */
  session?: string;
  /** The id of the member account signing in; none for the Owner's own sign-in. */
  member?: string;
  passwordHash?: string;
  /** For the code step after a passkey or security key: the credential that was just used, so removing it ends the step. */
  credentialId?: string;
  /** How the first step went: the code step is asked for after every method. */
  method?: "password" | "passkey" | "key";
  /** For registering through an invitation: the invitation's digest, the username and name chosen, and the new account's id. */
  digest?: string;
  username?: string;
  userId?: string;
  revision: string;
  expiresAt: number;
  /** WebAuthn challenge. */
  challenge?: string;
  /** For creating the first account: the owner it will create. */
  owner?: Owner;
  /** For adding a credential: "passkey" or "key", and its name. */
  credentialKind?: "passkey" | "key";
  name?: string;
  /** For authenticator setup: the new secret. */
  secret?: string;
  /** Wrong codes so far. */
  attempts?: number;
}

const pending = new Map<string, Pending>();
const MAX_ATTEMPTS = 5;

export const clearPending = cookie(config.ceremonyCookie, "", 0);

export function startPending(p: Omit<Pending, "expiresAt">): string {
  const now = Date.now();
  for (const [id, old] of pending) if (old.expiresAt <= now) pending.delete(id);
  const id = randomBytes(24).toString("base64url");
  pending.set(id, { ...p, expiresAt: now + config.ceremonyMs });
  return cookie(config.ceremonyCookie, id, config.ceremonyMs / 1000);
}

function find(req: IncomingMessage, kind: Pending["kind"]): [string, Pending] {
  const id = cookies(req)[config.ceremonyCookie];
  const p = id ? pending.get(id) : undefined;
  if (!id || !p || p.kind !== kind || p.expiresAt <= Date.now()) {
    if (id) pending.delete(id);
    throw new HttpError(400, kind === "code" || kind === "totp-setup" ? "That step expired. Start again." : "The passkey prompt expired. Try again.");
  }
  requireRevision(load(), p.revision);
  return [id, p];
}

/** Use the state once. */
export function takePending(req: IncomingMessage, kind: Pending["kind"]): Pending {
  const [id, p] = find(req, kind);
  pending.delete(id);
  return p;
}

/** For code entry: look without using it up. Call `fail` on a wrong code; after five, the step ends. */
export function peekPending(req: IncomingMessage, kind: Pending["kind"]) {
  const [id, p] = find(req, kind);
  return {
    p,
    done: () => pending.delete(id),
    fail: (message: string): never => {
      p.attempts = (p.attempts ?? 0) + 1;
      if (p.attempts >= MAX_ATTEMPTS) {
        pending.delete(id);
        throw new HttpError(429, "Too many wrong codes. Start again.");
      }
      throw new HttpError(401, message);
    },
  };
}
