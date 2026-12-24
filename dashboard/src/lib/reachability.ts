// Whether the dashboard's background refresh still reaches the server. The page keeps showing the last snapshot during
// an outage (snapshot.ts), so the shell says so and when it was last updated, instead of letting stale data pass
// for "nobody is connected" or "no devices".
import { useSyncExternalStore } from "react";

let lastOk = 0;
/** When the last refresh succeeded, while the latest one failed. Zero while everything is current. */
let staleSince = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function markReachable() {
  lastOk = Date.now();
  if (!staleSince) return;
  staleSince = 0;
  notify();
}

export function markUnreachable() {
  if (staleSince) return;
  staleSince = lastOk || Date.now();
  notify();
}

/** Zero while the server answers, otherwise the time of the last good refresh. */
export function useStaleSince() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => staleSince,
  );
}
