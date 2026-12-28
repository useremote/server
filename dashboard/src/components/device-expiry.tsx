// "Remove automatically": when a computer paired with a code is removed. Only the device's owner, or the
// Owner, changes it, after confirming it's them. The server checks both and records each change.
import { useState } from "react";
import { Select } from "@cloudflare/kumo/components/select";
import { backend, REMOVE_AFTER, type RemoveAfter } from "../lib/backend";
import { isOwnerAccount } from "../lib/owner";
import { run, useStore } from "../lib/store";
import type { Device } from "../lib/types";
import { SettingRow } from "./common";
import { formatDateTime } from "../lib/clock";

export function DeviceExpiry({ device }: { device: Device }) {
  const me = useStore(s => s.me);
  const [saving, setSaving] = useState(false);
  const allowed = !!me && (isOwnerAccount(me) || !!device.owns);
  if (!allowed && !device.expiresAt) return null;
  // The date it has now is the select's value, beside the choices that replace it.
  const until = device.expiresAt ? formatDateTime(device.expiresAt) : undefined;
  return (
    <SettingRow label="Remove automatically">
      {!allowed ? <span className="text-base text-kumo-subtle">{until}</span> : (
        <Select aria-label="Remove automatically" className={until ? "w-56" : "w-56 max-sm:w-40"} disabled={saving}
          items={until ? { until, ...REMOVE_AFTER } : REMOVE_AFTER} value={until ? "until" : "never"}
          onValueChange={async value => {
            if (typeof value !== "string" || !(value in REMOVE_AFTER)) return;
            if (value === "never" && !device.expiresAt) return;
            setSaving(true);
            await run(() => backend.setDeviceExpiry(device.id, value as RemoveAfter), "Couldn't change when it's removed",
              value === "never" ? "This device won't be removed automatically" : `This device will be removed in ${REMOVE_AFTER[value as RemoveAfter]}`);
            setSaving(false);
          }} />
      )}
    </SettingRow>
  );
}
