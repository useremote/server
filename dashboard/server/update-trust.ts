// Release signature checks for the update check. Kept apart from update.ts so tests can call it
// without the network. See packages/shared/releases.ts for what makes a release installable.
import { createPublicKey, verify } from "node:crypto";
import { KEY_SETS, SIGNATURE_CONTEXT, type KeySet } from "@remote/shared/releases";

function rawKey(value: string, length: number, algorithm: "ed25519" | "ml-dsa-65") {
  const key = Buffer.from(value, "base64");
  if (key.length !== length || key.toString("base64") !== value) throw new Error("Invalid release public key for " + algorithm + ".");
  return createPublicKey({ format: "raw-public", asymmetricKeyType: algorithm, key });
}

/** An invalid pin must never silently turn off verification. */
export function trustedKeys(list: readonly string[], mlPin?: string) {
  const ml = mlPin ? rawKey(mlPin, 1952, "ml-dsa-65") : undefined;
  return list.map((value) => ({ ed: rawKey(value, 32, "ed25519"), ml }));
}

export type TrustedKeys = ReturnType<typeof trustedKeys>;

/** The raw public pins of one key set: Ed25519 keys, and the ML-DSA-65 key that each of them must be paired with. */
export interface Pins {
  ed: readonly string[];
  ml?: string;
}
export type ReleasePins = Record<KeySet, Pins>;
/** The parsed keys of both sets. Stable releases verify only against `stable`, Dev releases only against `prerelease`. */
export type ReleaseTrust = Record<KeySet, TrustedKeys>;

/** An ML-DSA pin without an Ed25519 pin trusts nothing: that set is left empty rather than half-configured. */
export function releaseTrust(pins: ReleasePins): ReleaseTrust {
  return { stable: trustedKeys(pins.stable.ed, pins.stable.ml), prerelease: trustedKeys(pins.prerelease.ed, pins.prerelease.ml) };
}

const SET_NAMES: Record<KeySet, { label: string; ed: string; ml: string }> = {
  stable: { label: "stable", ed: "REMOTE_RELEASE_PUBLIC_KEY", ml: "REMOTE_RELEASE_MLDSA65_PUBLIC_KEY" },
  prerelease: { label: "Dev pre-release", ed: "REMOTE_PRERELEASE_PUBLIC_KEY", ml: "REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY" },
};

/** Startup warnings for key sets that are configured only in part (review L-4). */
export function trustWarnings(pins: ReleasePins): string[] {
  const out: string[] = [];
  for (const set of KEY_SETS) {
    const { label, ed, ml } = SET_NAMES[set];
    if (pins[set].ed.length && !pins[set].ml) out.push(`The ${label} release key set has ${ed} but no ${ml}, so update checks for those releases verify Ed25519 only and are not post-quantum. Set ${ml} as well.`);
    if (!pins[set].ed.length && pins[set].ml) out.push(`The ${label} release key set has ${ml} but no ${ed}, so it trusts no release. Set ${ed} as well.`);
  }
  return out;
}

/** A signature's bytes, when `value` is their canonical base64. */
function decode(value: string, length: number) {
  if (value.length !== 4 * Math.ceil(length / 3)) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === length && bytes.toString("base64") === value ? bytes : null;
}

export function verifyManifest(manifest: Buffer, signature: string, keys: TrustedKeys, mlSignature?: string) {
  const sig = decode(signature, 64);
  if (!sig) return false;
  const mlSig = mlSignature && decode(mlSignature, 3309);
  const signed = Buffer.concat([Buffer.from(SIGNATURE_CONTEXT, "utf8"), manifest]);
  return keys.some(({ ed, ml }) => verify(null, signed, ed, sig) && (!ml || (!!mlSig && verify(null, signed, ml, mlSig))));
}
