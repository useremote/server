// The maintenance lock: while `remote-server backup restore` replaces the data folder's files, nothing may start a
// server on it. The CLI holds <data>/maintenance.lock from before it checks the backup until the files are in place;
// `remote-server start` and the server itself (main.ts) refuse to start while a live process holds it. A lock left by
// a process that has ended, on this computer, is removed by the next one to look.
import { hostname } from "node:os";
import { join } from "node:path";
import { readFileSync, rmSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { alive } from "./data-dir.ts";
import { writePrivateFile } from "./private-files.ts";

export const MAINTENANCE_LOCK = "maintenance.lock";

export class MaintenanceError extends Error {}

type Holder = { pid: number; host: string; what: string; nonce: string; at: string };

function read(path: string): Holder | null {
  try {
    const h = JSON.parse(readFileSync(path, "utf8")) as Holder;
    return h && typeof h.pid === "number" ? h : null;
  } catch {
    return null;
  }
}

/** The live process holding the maintenance lock, or null. Removes a lock its process left behind on this computer. */
export function maintenanceHolder(dataDir: string): Holder | null {
  const path = join(dataDir, MAINTENANCE_LOCK);
  const h = read(path);
  if (!h) return null;
  if (h.host === hostname() && !alive(h.pid)) {
    rmSync(path, { force: true });
    return null;
  }
  return h;
}

/** Takes the maintenance lock for `what` (shown to anyone refused), or throws MaintenanceError. Returns the release. */
export function holdMaintenance(dataDir: string, what: string): () => void {
  const path = join(dataDir, MAINTENANCE_LOCK);
  const nonce = randomBytes(12).toString("hex");
  for (let attempt = 0; ; attempt++) {
    try {
      writePrivateFile(path, JSON.stringify({ pid: process.pid, host: hostname(), what, nonce, at: new Date().toISOString() } satisfies Holder), { exclusive: true });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 2) throw e;
      const h = maintenanceHolder(dataDir);
      if (h) throw new MaintenanceError(`Remote Server is busy ${h.what} (process ${h.pid}${h.host !== hostname() ? ` on ${h.host}` : ""}). Try again when it finishes.`);
      // Unreadable (damaged): nobody can be holding it through this file, so it goes.
      rmSync(path, { force: true });
    }
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    process.off("exit", release);
    if (read(path)?.nonce === nonce) {
      try {
        unlinkSync(path);
      } catch {}
    }
  };
  process.once("exit", release);
  return release;
}
