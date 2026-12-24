// Adds or refreshes one demo member: the username "demo", "Demo User", Control on every paired device, and a new
// random password, printed at the end. Run it with no dashboard using the data folder:
//   REMOTE_AUTH_FILE=/path/to/auth.json npm run demo-user -w apps/dashboard
import { randomBytes } from "node:crypto";
import { config } from "./config.ts";
import { DataError, LockHeld, prepareDataDir } from "./data-dir.ts";
import { hashPassword } from "./password.ts";
import { newAccountId, update, type Grant } from "./store.ts";

const USERNAME = "demo";
const NAME = "Demo User";

// Take the data folder as a server would (lock, schema checks), so no dashboard starts while this runs. Refuse while
// one holds it: a running dashboard would not expect members to change under it.
let release: () => void;
try {
  release = prepareDataDir(config.authFile);
} catch (e) {
  if (e instanceof LockHeld) {
    console.error(`A dashboard is using ${config.authFile}. Stop it, then run this again.`);
    process.exit(1);
  }
  if (e instanceof DataError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}

try {
  const password = randomBytes(12).toString("base64url");
  const hash = await hashPassword(password);
  const devices = update(d => {
    if (!d.owner) throw new Error("This file has no owner yet. Create the owner's account first.");
    if (d.owner.username === USERNAME) throw new Error(`The owner already uses the username ${USERNAME}.`);
    const now = new Date().toISOString();
    // Refreshing keeps the account's permanent id, so its history stays with it.
    const id = d.members?.find(m => m.username === USERNAME)?.id ?? newAccountId();
    d.members = (d.members ?? []).filter(m => m.id !== id);
    d.members.push({ id, username: USERNAME, name: NAME, password: { hash, changedAt: now }, createdAt: now });
    d.grants = d.grants.filter(g => g.userId !== id);
    const grants: Grant[] = d.devices.map(device => ({
      id: randomBytes(16).toString("hex"), userId: id, deviceId: device.id, access: "user",
      expiresAt: null, inviteUntil: Date.now(), accepted: true, permissions: { clipboard: false, files: false, elevated: false, terminal: false },
    }));
    d.grants.push(...grants);
    // Old sessions of the demo account end with the old password.
    for (const [key, s] of Object.entries(d.sessions)) if (s.member === id) delete d.sessions[key];
    return d.devices.length;
  });
  console.log(`Demo member ready in ${config.authFile}`);
  console.log(`  Username: ${USERNAME}`);
  console.log(`  Password: ${password}`);
  console.log(`  Access:   Control on ${devices} device(s)`);
  if (!devices) console.log("  No devices are paired yet: run this again after pairing to grant them.");
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  release();
}
