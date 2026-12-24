// Renames an account's username from the server itself, for when nobody can do it in the dashboard. Run it on the computer
// that holds the data folder, with the dashboard stopped (it takes the folder as a server would):
//   node scripts/rename-account.ts <current-username> <new-username>
// from apps/dashboard, or from the repository root:
//   node apps/dashboard/scripts/rename-account.ts <current-username> <new-username>
// REMOTE_AUTH_FILE points it at a data file other than the default one. The account keeps its permanent id, so its
// access, sessions and history stay with it; the old username is kept and reserved for 30 days, and a security event
// ("Username changed") is added to History. Add --dry-run to check the change without saving it.
import { activity } from "../server/activity.ts";
import { renameAccount, RESERVED_DAYS } from "../server/accounts.ts";
import { config } from "../server/config.ts";
import { DataError, LockHeld, prepareDataDir } from "../server/data-dir.ts";
import { accountByUsername, load, update } from "../server/store.ts";
import { normalizeUsername } from "../server/usernames.ts";

/** Thrown inside the update to leave without saving. */
class DryRun extends Error {
  renamed: { from: string; to: string };
  constructor(renamed: { from: string; to: string }) {
    super("dry run");
    this.renamed = renamed;
  }
}

const args = process.argv.slice(2).filter(a => !a.startsWith("--"));
const dry = process.argv.includes("--dry-run");
const [from, to] = [normalizeUsername(args[0]), normalizeUsername(args[1])];
if (args.length !== 2 || !from || !to) {
  console.error("Usage: node scripts/rename-account.ts <current-username> <new-username> [--dry-run]");
  process.exit(1);
}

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
  const found = accountByUsername(load(), from);
  if (!found) throw new Error(`No account has the username ${from}.`);
  const done = update(d => {
    const renamed = renameAccount(d, found.id, to);
    if (dry) throw new DryRun(renamed);
    return { journal: d.owner!.id, ...renamed };
  });
  activity(done.journal, done.name, "User", `Username changed from ${done.from} to ${done.to} by the server's administrator`, done.name, "", "local", done.id);
  console.log(`Renamed ${done.from} to ${done.to} in ${config.authFile}.`);
  console.log(`The account keeps its id, access and history. ${done.from} is reserved for ${RESERVED_DAYS} days.`);
} catch (e) {
  if (e instanceof DryRun) console.log(`Dry run: ${e.renamed.from} could be renamed to ${e.renamed.to}. Nothing was saved.`);
  else {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} finally {
  release();
}
