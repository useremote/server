// Windows permission prompts of a device, through the helper installed on it (Remote Connect's helper; docs/uac-internals.md in useremote/connect).
//
// The helper and this server talk through Remote Connect, which can only pass sealed records on or lose them. The server
// checks who may do what. The helper checks the prompt on screen, and nothing older than a few seconds counts there.
// Prompts and their pictures are kept in memory only.
import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import { createUacPeer, generateUacKeyPair, newUacContextId, type UacChannel } from "./uac-channel.ts";
import { UAC_TAG } from "./host-message.ts";
import { hosts } from "./host-state.ts";
import { load, update } from "./store.ts";

const CHALLENGE = Buffer.from("RUH1"), KEY = Buffer.from("RUK1");
const OP = { hello: 1, ping: 2, pong: 3, answer: 4, input: 5, prompt: 6, closed: 7, refused: 8 } as const;
/** How long a record of ours counts, measured from a time the helper's clock has already passed. */
const OURS_MS = 3_000n;
const PING_MS = 2_000, SILENCE_MS = 6_000, ANSWER_MS = 5_000, ENROLL_MS = 30 * 60_000;
const DESKTOP = Buffer.alloc(16);
const never = (1n << 64n) - 1n;

export type Prompt = { id: string; /** `other` asks for a password or has a layout the helper doesn't know: nobody can approve it from a notification. */
  kind: "consent" | "other"; expires: number; version: number; picture: Buffer };
/** What became of a prompt. `gone` was answered or closed at the computer, or in a session. */
export type Outcome = "gone" | "yes" | "no" | "expired" | "lost";
/** What became of an answer. `refused`: the helper pressed nothing. */
export type Answer = Outcome | "refused";
export type UacHooks = {
  /** Whether an Administrative session runs now, whose input the helper may take. */
  lease(): boolean;
  /** The helper can be reached, or no longer. */
  ready(ready: boolean): void;
  /** A prompt opened (`isNew`), or its picture or kind changed. */
  prompt(prompt: Prompt, isNew: boolean): void;
  closed(prompt: Prompt, outcome: Outcome): void;
};

/** The code that proves the key relayed by Remote Connect is the installed helper's (enrollment.rs code). */
export function enrollmentCode(device: string, server: Buffer, helper: Buffer) {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let bits = createHash("sha256").update("Remote UAC code v1\0").update(device, "ascii").update(server).update(helper).digest().readBigUInt64BE() >> 4n;
  let code = "";
  for (let i = 0; i < 12; i++, bits >>= 5n) code = alphabet[Number(bits & 31n)] + code;
  return code;
}
export const readCode = (raw: unknown) => typeof raw !== "string" || raw.length > 40 ? "" :
  raw.toUpperCase().replace(/[^0-9A-Z]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");

/** One conversation with one helper. It starts over by itself after any error or silence. */
export class UacLink {
  ready = false;
  prompt?: Prompt;
  #peer; #send; #hooks; #now;
  #challenge?: UacChannel;
  #channel?: UacChannel;
  #asked = 0; #heard = 0; #pinged = 0;
  /** When each ping without a pong yet left. */
  #pings: number[] = [];
  /** The helper's clock: at `at` of ours it had passed `low`, and at `from` it had not passed it yet. */
  #clock = { low: 0n, at: 0, from: 0 };
  #lease = false;
  #last?: string;
  #answer?: { id: string; done(answer: Answer): void };

  constructor(device: string, keys: { secret: Buffer; helper: Buffer }, send: (record: Buffer) => void, hooks: UacHooks, now = () => performance.now()) {
    this.#peer = createUacPeer("server", Buffer.from(device, "ascii"), keys.secret, keys.helper);
    this.#send = send;
    this.#hooks = hooks;
    this.#now = now;
  }

  start() {
    this.stop();
    const id = newUacContextId();
    this.#challenge = this.#peer.context(id, never);
    this.#asked = this.#now();
    this.#send(Buffer.concat([CHALLENGE, id]));
  }

  stop() {
    const was = this.ready, prompt = this.prompt;
    this.ready = false;
    this.prompt = this.#challenge = this.#channel = undefined;
    this.#pings = [];
    this.#settle("lost");
    if (prompt) this.#hooks.closed(prompt, "lost");
    if (was) this.#hooks.ready(false);
  }

  /** Called about once a second, and whenever the lease may have changed. */
  tick() {
    const now = this.#now();
    if (!this.#channel) {
      if (now - this.#asked >= SILENCE_MS) this.start();
      return;
    }
    if (now - this.#heard >= SILENCE_MS) return this.start();
    if (now - this.#pinged >= PING_MS || this.#hooks.lease() !== this.#lease) this.#ping();
  }

  receive(record: Buffer) {
    // A late record of the conversation before says nothing about this one.
    if (this.#channel) try { this.#message(this.#channel.open(record, this.#helperTime("latest"))); } catch { this.start(); }
    else if (this.#challenge) try { this.#hello(this.#challenge.open(record, 0n)); } catch { /* not the answer to this challenge */ }
  }

  /** Presses Yes or No. Only the first answer to a prompt counts. */
  answer(id: string, approve: boolean): Promise<Answer> | undefined {
    if (!this.ready || this.#answer || this.prompt?.id !== id || this.prompt.kind !== "consent" || Date.now() >= this.prompt.expires) return undefined;
    return new Promise(resolve => {
      const timer = setTimeout(() => this.#settle("lost"), ANSWER_MS);
      this.#answer = { id, done: answer => { clearTimeout(timer); resolve(answer); } };
      this.#seal(OP.answer, Buffer.from(id, "hex"), Buffer.of(approve ? 1 : 0));
    });
  }

  /** One input line, for this prompt or for the desktop. `display` counts as the engine does; none is the primary one. */
  input(line: string, prompt?: string, display?: number) {
    if (!this.ready || !this.#hooks.lease()) return this.tick();
    if (!this.#lease) this.#ping();
    this.#seal(OP.input, prompt ? Buffer.from(prompt, "hex") : DESKTOP, Buffer.of(display !== undefined && display >= 0 && display < 255 ? display : 255), Buffer.from(line));
  }

  #ping() {
    const now = this.#now();
    this.#lease = this.#hooks.lease();
    this.#pinged = now;
    this.#pings.push(now);
    this.#seal(OP.ping, Buffer.of(this.#lease ? 1 : 0));
  }

  #seal(op: number, ...body: Buffer[]) {
    if (this.#channel) this.#send(this.#channel.seal(Buffer.concat([Buffer.of(op), ...body]), this.#helperTime("earliest") + OURS_MS));
  }

  /** Bounds for the helper's clock now: a sample is older than its arrival and newer than what it answers. */
  #helperTime(bound: "earliest" | "latest") {
    const { low, at, from } = this.#clock;
    return low + BigInt(Math.floor(this.#now() - (bound === "earliest" ? at : from)));
  }

  #hello(body: Buffer) {
    if (body.length !== 25 || body[0] !== OP.hello) return;
    const now = this.#now();
    this.#clock = { low: body.readBigUInt64BE(17), at: now, from: this.#asked };
    this.#channel = this.#peer.context(body.subarray(1, 17), never);
    this.#challenge = undefined;
    this.#heard = now;
    this.#ping();
  }

  #message(body: Buffer) {
    const op = body[0];
    if (op === OP.pong && body.length === 9) {
      const from = this.#pings.shift();
      if (from === undefined) throw new Error("Unexpected pong");
      this.#heard = this.#now();
      this.#clock = { low: body.readBigUInt64BE(1), at: this.#heard, from };
      if (!this.ready) { this.ready = true; this.#hooks.ready(true); }
      return;
    }
    if (!this.ready || body.length < 18) throw new Error("Invalid helper message");
    const id = body.toString("hex", 1, 17), value = body[17]!;
    if (op === OP.prompt && body.length >= 22) {
      const old = this.prompt?.id === id ? this.prompt : undefined;
      if (this.prompt && !old) this.#close("gone");
      this.prompt = { id, kind: value === 1 ? "consent" : "other", expires: old?.expires ?? Date.now() + Math.min(body.readUInt32BE(18), 120_000),
        version: (old?.version ?? 0) + 1, picture: Buffer.from(body.subarray(22)) };
      const isNew = this.#last !== id;
      this.#last = id;
      this.#hooks.prompt(this.prompt, isNew);
    } else if (op === OP.closed) {
      if (this.prompt?.id === id) this.#close((["gone", "yes", "no", "expired"] as const)[value] ?? "gone");
    } else if (op === OP.refused) {
      if (this.prompt?.id === id && value === 1) {
        this.prompt.kind = "other";
        this.prompt.version++;
        this.#hooks.prompt(this.prompt, false);
      }
      if (this.#answer?.id === id) this.#settle("refused");
    } else throw new Error("Unknown helper message");
  }

  #close(outcome: Outcome) {
    const prompt = this.prompt!;
    this.prompt = undefined;
    this.#settle(outcome);
    this.#hooks.closed(prompt, outcome);
  }

  #settle(answer: Answer) {
    const waiting = this.#answer;
    this.#answer = undefined;
    waiting?.done(answer);
  }
}

export type UacState = { send: (data: string | Buffer) => void; close: () => void; hooks: UacHooks; up: boolean; link?: UacLink };
/** Keys offered to a helper that is being installed, until the owner entered its code. Kept in memory. */
const enrolling = new Map<string, { secret: Buffer; publicKey: Buffer; helper?: Buffer; tries: number; until: number }>();

const relay = (entry: UacState, record: Buffer) => entry.send(Buffer.concat([UAC_TAG, record]));
const waiting = (deviceId: string) => {
  const mine = enrolling.get(deviceId);
  if (mine && mine.until > Date.now()) return mine;
  enrolling.delete(deviceId);
  return undefined;
};

/** Remote Connect came online for this device. */
export function uacHost(socket: WebSocket, hooks: UacHooks): UacState {
  const send = (data: string | Buffer) => { if (socket.readyState === WebSocket.OPEN) socket.send(data); };
  const entry: UacState = {
    send, up: false,
    hooks: { ...hooks, ready: ready => { send(JSON.stringify({ op: "uac-ready", ready })); hooks.ready(ready); } },
    close() { clearInterval(timer); entry.link?.stop(); },
  };
  const timer = setInterval(() => { if (entry.up) entry.link?.tick(); }, 1000).unref();
  return entry;
}

/** Starts over with the keys on file, or asks a new helper for its key. */
function connect(deviceId: string, entry: UacState) {
  entry.link?.stop();
  entry.link = undefined;
  if (!entry.up) return;
  const keys = load().devices.find(x => x.id === deviceId)?.uac;
  if (waiting(deviceId)) return relay(entry, KEY);
  if (!keys) return;
  entry.link = new UacLink(deviceId, { secret: Buffer.from(keys.secret, "hex"), helper: Buffer.from(keys.helper, "hex") }, record => relay(entry, record), entry.hooks);
  entry.link.start();
}

/** Remote Connect's own messages: whether the helper's pipe is open, and that someone there turns the setting on. */
export function uacMessage(deviceId: string, entry: UacState, m: { op: string; up?: unknown }) {
  if (m.op === "uac-link") {
    entry.up = m.up === true;
    connect(deviceId, entry);
  } else if (m.op === "uac-begin") {
    enrolling.set(deviceId, { ...generateUacKeyPair(), tries: 0, until: Date.now() + ENROLL_MS });
    entry.send(JSON.stringify({ op: "uac-key", key: enrolling.get(deviceId)!.publicKey.toString("hex") }));
  }
}

/** A record from the helper. */
export function uacFrame(deviceId: string, entry: UacState, record: Buffer) {
  const mine = waiting(deviceId);
  if (record.length === 36 && record.subarray(0, 4).equals(KEY)) {
    // The first one stands: the owner's code says whether it is the right one.
    if (mine && !mine.helper) mine.helper = Buffer.from(record.subarray(4));
  } else entry.link?.receive(record);
}

/** Remote Connect says the helper isn't installed: its keys are of no use any more. */
export function uacRemoved(deviceId: string) {
  if (!load().devices.find(x => x.id === deviceId)?.uac) return;
  update(d => { delete d.devices.find(x => x.id === deviceId)?.uac; });
  const entry = hosts.get(deviceId)?.uac;
  if (entry) connect(deviceId, entry);
}

/** The owner's code. True when it matches the helper's key, which is then on file. */
export function uacEnroll(deviceId: string, code: string): "done" | "wrong" | "none" {
  const mine = waiting(deviceId);
  if (!mine?.helper) return "none";
  if (code !== enrollmentCode(deviceId, mine.publicKey, mine.helper)) {
    // A typing mistake is fine. Guessing isn't: the setting has to be turned on again.
    if (++mine.tries >= 5) enrolling.delete(deviceId);
    return "wrong";
  }
  update(d => {
    const device = d.devices.find(x => x.id === deviceId);
    if (device) device.uac = { secret: mine.secret.toString("hex"), helper: mine.helper!.toString("hex") };
  });
  mine.secret.fill(0);
  enrolling.delete(deviceId);
  const entry = hosts.get(deviceId)?.uac;
  if (entry) connect(deviceId, entry);
  return "done";
}

export const uacLink = (deviceId: string) => hosts.get(deviceId)?.uac?.link;
/** For the device's owner: whether it waits for the code, is set up, or neither. */
export const uacState = (deviceId: string, keys: unknown): "code" | "on" | "off" => waiting(deviceId)?.helper ? "code" : keys ? "on" : "off";
