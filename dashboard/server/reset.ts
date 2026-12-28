// For a lost passkey or password only. Run it on the server itself:
//   npm run reset-passkeys -- --yes
// It removes the account and every sign-in method and session. The first person to complete setup becomes the owner.
import { config } from "./config.ts";
import { DataError, LockHeld, activityFile, checkActivitySchema, checkAuthSchema, prepareDataDir } from "./data-dir.ts";
import { changeCredentials, load } from "./store.ts";

// Never rewrite data from a newer dashboard. With no dashboard running, take the data folder as a server would (lock,
// schema checks, migration), so none starts while this runs. While one runs here it holds the folder and has already
// checked and migrated the file: check the schema only, and write through the same per-write lock (store.ts), so
// resetting a running dashboard still works.
try {
  try {
    prepareDataDir(config.authFile);
  } catch (e) {
    if (!(e instanceof LockHeld)) throw e;
    checkAuthSchema(config.authFile);
    checkActivitySchema(activityFile(config.authFile));
  }
} catch (e) {
  if (!(e instanceof DataError)) throw e;
  console.error(e.message);
  process.exit(1);
}

if (!process.argv.includes("--yes")) {
  const { owner, passkeys } = load();
  console.log(`This removes the owner (${owner?.name ?? "none"}), ${passkeys.length} passkey(s) and security key(s), the password, authenticator app, single sign-on settings and every session in ${config.authFile}.`);
  console.log("The first person to complete setup becomes the owner. Restrict access until setup is complete. To go ahead: npm run reset-passkeys -- --yes");
  process.exit(1);
}
changeCredentials(load().revision, (d) => {
  d.owner = null;
  d.passkeys = [];
  d.password = null;
  d.totp = null;
  d.sessions = {};
  d.devices = [];
  delete d.devicePolicies;
  delete d.removedDevices;
  d.grants = [];
  d.members = [];
  d.server = {};
});
console.log(`Done. Open ${config.wantedOrigin} to create the new account.`);
