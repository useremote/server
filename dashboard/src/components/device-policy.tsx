import { Switch } from "@cloudflare/kumo/components/switch";
import type { Device, DevicePolicy } from "../lib/types";
import { SettingRow, SettingsSection } from "./common";

const defaults: DevicePolicy = {
  requireApproval: false,
  privacy: { clipboard: true, files: true, audio: true, elevated: true },
};

export type PolicyKey = keyof DevicePolicy["privacy"] | "requireApproval";
export type PolicyValues = Record<PolicyKey, boolean>;

const fields: ReadonlyArray<{ key: PolicyKey; label: string; help?: string; tip?: string }> = [
  { key: "clipboard", label: "Allow clipboard sync" },
  { key: "files", label: "Allow file transfers" },
  { key: "audio", label: "Share device audio" },
  { key: "elevated", label: "Allow Ctrl+Alt+Del and other protected keys", tip: "Keys Windows keeps for itself. They can lock the computer or open Task Manager." },
];

/** The device's saved policy as flat switches. */
export function policyValues(device: Device): PolicyValues {
  const policy = device.policy ?? defaults;
  return { requireApproval: policy.requireApproval, ...policy.privacy };
}

export const policyFrom = ({ requireApproval, ...privacy }: PolicyValues): DevicePolicy => ({ requireApproval, privacy });

/** What any session on the device may use, whatever a person was given. The device page saves it with its settings. */
export function DevicePolicySettings({ values, onChange }: { values: PolicyValues; onChange: (key: PolicyKey, on: boolean) => void }) {
  return (
    <SettingsSection title="Sharing limits" description="For everyone who connects to this device, whatever their own access allows.">
      {fields.map(({ key, label, help, tip }) => (
        <SettingRow key={key} label={label} help={help} tip={tip}>
          <Switch aria-label={label} checked={values[key]} onCheckedChange={checked => onChange(key, checked)} />
        </SettingRow>
      ))}
    </SettingsSection>
  );
}
