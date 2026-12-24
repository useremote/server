import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { StethoscopeIcon } from "@phosphor-icons/react";
import { defaultGlobalSettings, defaultSessionSettings, type PersonalSettings, type ServerSettings, type SettingValue } from "../lib/types";
import { actions, run, useStore } from "../lib/store";
import { isAdmin } from "../lib/access";
import { isOwnerAccount } from "../lib/owner";
import { automaticReset, changeSetting, globalFields, overrideNotes, personalFields, QUALITY, sessionFields } from "../lib/settings";
import { backend } from "../lib/backend";
import { navigate, Redirect } from "../lib/router";
import { AdvancedSection, PageHeader, SaveBar, SettingRow, SettingsSection } from "../components/common";
import { ScopeSettings } from "../components/scope-settings";
import { UpdateChannelSection } from "../components/update";
import { TransferOwnership } from "../components/transfer-ownership";
import { AppShell } from "../components/shell";
import { AccountSettings } from "./account";

export type SettingsTab = "preferences" | "account" | "server";
const paths: Record<SettingsTab, string> = { preferences: "/settings", account: "/settings/account", server: "/settings/server" };

/** Everything about you and, for admins, the server. */
export function SettingsPage({ tab }: { tab: SettingsTab }) {
  const admin = useStore(s => isAdmin(s.me));
  if (tab === "server" && !admin) return <Redirect to="/settings" />;
  return (
    <AppShell crumbs={[{ label: "Settings" }]}>
      <PageHeader title="Settings" />
      <Tabs variant="underline" value={tab} onValueChange={v => navigate(paths[v as SettingsTab])} listClassName="w-full border-b border-kumo-line"
        tabs={[{ value: "preferences", label: "Preferences" }, { value: "account", label: "Account" }, ...(admin ? [{ value: "server", label: "Server" }] : [])]} />
      <div className="mx-auto grid w-full max-w-[800px] grid-cols-[minmax(0,1fr)] gap-8">
        {tab === "account" ? <AccountSettings /> : tab === "server" ? <Server /> : <Preferences />}
      </div>
    </AppShell>
  );
}

// ---------- preferences ----------

const preferenceFields = [
  ...personalFields.filter(f => f.key === "theme").map(f => ({ ...f, section: "Appearance" })),
  // Your starting point for every device. The controls in a session change one device in one browser.
  ...sessionFields.filter(f => f.section === QUALITY).map(f => ({ ...f, section: "Streaming" })),
];
const preferenceDefaults: Record<string, SettingValue> = { ...defaultSessionSettings, theme: "system" };

function Preferences() {
  const saved = useStore(s => s.personal);
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(saved), [saved]);
  const edits = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== saved[key as keyof PersonalSettings]));
  const dirty = Object.keys(edits).length > 0;
  return (
    <>
      <ScopeSettings fields={preferenceFields} values={draft}
        onChange={(key, value) => setDraft(d => changeSetting(d, key, value))}
        notes={overrideNotes(draft)} sectionResets={{ Streaming: automaticReset }}
        descriptions={{ Streaming: "Used for every device you connect to. You can change one device from the toolbar while connected." }}
        defaults={preferenceDefaults} onResetMany={entries => setDraft(d => ({ ...d, ...entries }))} />
      <SaveBar dirty={dirty} saving={saving} onDiscard={() => setDraft(saved)} onSave={async () => {
        setSaving(true);
        await actions.savePreferences(edits);
        setSaving(false);
      }} />
    </>
  );
}

// ---------- server ----------

const pick = (key: string, section: string) => globalFields.filter(f => f.key === key).map(f => ({ ...f, section }));
const advancedFields = [
  ...pick("session_idle_timeout_minutes", "Sessions"),
  ...["max_allowed_stream_resolution", "max_allowed_frame_rate", "max_allowed_bitrate"].flatMap(key => pick(key, "Limit bandwidth")),
];

function Server() {
  const saved = useStore(s => s.server);
  const owner = useStore(s => isOwnerAccount(s.me));
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(saved), [saved]);
  const dirty = (Object.keys(draft) as (keyof ServerSettings)[]).some(k => draft[k] !== saved[k]);
  const change = (key: string, value: SettingValue) => setDraft(d => changeSetting(d, key, value));
  // Desktop streaming is on unless an older version turned it off: only then is there anything to choose.
  const general = [...pick("instance_name", "General"), ...(saved.native_host_enabled ? [] : pick("native_host_enabled", "General"))];
  const settings = { values: draft, onChange: change, defaults: defaultGlobalSettings,
    onResetMany: (entries: Record<string, SettingValue>) => setDraft(d => ({ ...d, ...entries })) };
  return (
    <>
      <ScopeSettings fields={general} {...settings} />
      {owner && <>
        <SettingsSection title="Adding devices">
          <AdminsAddDevices />
        </SettingsSection>
        <SettingsSection title="Troubleshooting">
          <SettingRow label="Diagnostics" help="Check that Remote Server is set up correctly and can be reached, and copy a report if you need help.">
            <Button icon={<StethoscopeIcon />} onClick={() => navigate("/settings/diagnostics")}>Run tests</Button>
          </SettingRow>
        </SettingsSection>
      </>}
      <AdvancedSection>
        <ScopeSettings fields={advancedFields} {...settings} />
        <UpdateChannelSection />
        {owner && <SettingsSection title="Ownership">
          <SettingRow label="Transfer ownership">
            <TransferOwnership />
          </SettingRow>
        </SettingsSection>}
      </AdvancedSection>
      <SaveBar dirty={dirty} saving={saving} onDiscard={() => setDraft(saved)} onSave={async () => {
        setSaving(true);
        await actions.saveServer(draft);
        setSaving(false);
      }} />
    </>
  );
}

/** The Owner's choice, applied at once: whether Admins may create pairing codes. Turning it off withdraws theirs. */
function AdminsAddDevices() {
  const on = useStore(s => s.policies?.adminsAddDevices ?? true);
  const [saving, setSaving] = useState(false);
  return (
    <SettingRow label="Admins can add devices" help="Admins can create pairing codes in Add device. Off, only you can.">
      <Switch aria-label="Admins can add devices" checked={on} disabled={saving} onCheckedChange={async checked => {
        setSaving(true);
        await run(() => backend.savePolicies({ adminsAddDevices: checked }), "Couldn't change who can add devices",
          checked ? "Admins can add devices" : "Only you can add devices");
        setSaving(false);
      }} />
    </SettingRow>
  );
}
