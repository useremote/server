import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Meter } from "@cloudflare/kumo/components/meter";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Text } from "@cloudflare/kumo/components/text";
import { call } from "../lib/remote-backend";
import { colorCapabilities, type DecoderReport } from "@remote/engine-client";
import { decoderReport } from "../lib/stream";
import type { Device, DeviceSettings } from "../lib/types";
import { defaultDeviceSettings, normalizeSettings } from "../lib/types";
import { deviceFields, type Field } from "../lib/settings";
import { navigate } from "../lib/router";
import { actions, openDialog, toasts, useStore } from "../lib/store";
import { deviceIcon } from "../lib/icons";
import { AdvancedSection, Card, DashboardRefreshButton, LocalTimestamp, Meta, PinToggle, Row, SaveBar, SettingRow, SettingsSection, StatusBadge, deviceStatus } from "../components/common";
import { DeviceMenu } from "../components/dialogs";
import { ScopeSettings } from "../components/scope-settings";
import { AppShell } from "../components/shell";
import { DeviceAction } from "../components/device-action";
import { DeviceActivity, useTerminals } from "../components/device-activity";
import { PeopleWithAccess } from "../components/people-access";
import { DevicePolicySettings, policyFrom, policyValues, type PolicyKey, type PolicyValues } from "../components/device-policy";
import { DeviceExpiry } from "../components/device-expiry";
import { PermissionPromptCode } from "../components/permission-prompts";
import { FileManager } from "./files";
import { connectUnavailable } from "./connect";
import { InfoTip } from "../components/tip";

type DeviceTab = "overview" | "files" | "terminal" | "settings";

/**
 * Whether a terminal can be offered for this device: to the Owner, Admins and Users who were given it (the server
 * says which in `device.terminal`). The tab stays out while the answer is unknown, and goes away when someone turned
 * the terminal off, either in this server's settings or on the computer.
 */
function useTerminalTab(id: string, owner: boolean) {
  const [state, setState] = useState<"unknown" | "on" | "off">("unknown");
  useEffect(() => {
    if (!owner) return;
    let live = true;
    call<{ available: boolean; reason?: string }>("GET", `/api/devices/${id}/terminal`).then(
      r => live && setState(!r.available && /^(Hosting|The terminal) is turned off/i.test(r.reason ?? "") ? "off" : "on"),
      () => live && setState("on"),
    );
    return () => { live = false; };
  }, [id, owner]);
  return owner && state === "on";
}

export const filesAllowed = (device: Device) => device.policy?.privacy.files !== false;

export function DeviceHeader({ device, tab }: { device: Device; tab: DeviceTab }) {
  // People who manage a device have its files and settings; others only what their access includes.
  const files = !!device.manages || device.fileTransfer === true;
  const terminal = useTerminalTab(device.id, device.terminal === true);
  const Icon = deviceIcon(device.type);
  const unavailable = connectUnavailable(device);
  // A tab appears only when it is allowed, except the one you are on.
  const tabs = [
    { value: "overview", label: "Overview" },
    // Offered to whoever has file transfer; the tab says why files are unavailable when they are.
    ...(files ? [{ value: "files", label: "Files" }] : []),
    ...(terminal || tab === "terminal" ? [{ value: "terminal", label: "Terminal" }] : []),
    ...(device.manages ? [{ value: "settings", label: "Settings" }] : []),
  ];
  const paths: Record<string, string> = { overview: "", files: "/files", terminal: "/terminal", settings: "/settings" };
  return (
    <>
      {/* On a phone the state goes under the name and Connect under the tabs, so the tabs stay put from one tab to the next. */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-y-1.5 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="flex min-h-9 min-w-0 items-center gap-x-2 max-sm:flex-wrap">
          <span className="flex min-w-0 items-center gap-2 max-sm:basis-full">
            <Icon size={24} className="shrink-0 text-kumo-default" aria-hidden />
            <Text as="h1" variant="heading" size="lg" truncate DANGEROUS_className="text-2xl leading-8">
              {device.name}
            </Text>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <StatusBadge device={device} />
            {unavailable && <InfoTip about={`About ${deviceStatus(device)}`} tip={unavailable} />}
          </span>
        </div>
        <div className="ml-2 flex items-center gap-2">
          {tab === "overview" && <span className="flex max-sm:hidden"><DashboardRefreshButton /></span>}
          <PinToggle size="base" pinned={device.pinned} name={device.name} onToggle={() => actions.togglePin(device.id)} />
          <DeviceMenu device={device} trigger="secondary" />
        </div>
        {tab === "overview" && <div className="flex empty:hidden sm:ml-2 max-sm:order-last max-sm:col-span-full max-sm:mt-4.5 max-sm:*:flex-1">
          <DeviceAction device={device} />
        </div>}
        <Meta className="col-span-full">
          {device.os}
          {device.address}
          {device.host}
        </Meta>
        {tabs.length > 1 && <div className="col-span-full mt-4.5 min-w-0"><Tabs
          variant="underline"
          value={tab}
          onValueChange={(v) => navigate(`/devices/${device.id}${paths[v] ?? ""}`)}
          tabs={tabs}
          listClassName="w-full border-b border-kumo-line"
        /></div>}
      </div>
    </>
  );
}

function NotFound() {
  return (
    <AppShell crumbs={[{ label: "Devices", href: "/devices" }, { label: "Not found" }]}>
      <Empty title="This device isn't on the server" contents={<Button onClick={() => navigate("/devices")}>Back to devices</Button>} />
    </AppShell>
  );
}

function HealthMeter({ label, value }: { label: string; value: number }) {
  return (
    <Meter
      label={label}
      value={value}
      customValue={`${value}%`}
      indicatorClassName={value >= 85 ? "from-kumo-warning via-kumo-warning to-kumo-warning" : undefined}
    />
  );
}

function percentage(value: number | undefined) {
  return typeof value === "number" && value >= 0 && value <= 100 ? value : undefined;
}

function formatUptime(seconds: number | undefined) {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} ${days === 1 ? "day" : "days"}${hours ? ` ${hours} h` : ""}`;
  if (hours > 0) return `${hours} h${minutes ? ` ${minutes} min` : ""}`;
  if (minutes > 0) return `${minutes} min`;
  return `${Math.floor(seconds)} s`;
}

function Detail({ label, children, stacked }: { label: string; children: React.ReactNode; stacked?: boolean }) {
  return (
    <Row className={stacked ? "flex-col items-start gap-1 text-base" : "flex-wrap justify-between gap-y-1 text-base"}>
      <span className="text-kumo-subtle">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </Row>
  );
}

export function DeviceOverviewPage({ id }: { id: string }) {
  const device = useStore((s) => s.devices.find((d) => d.id === id));
  const terminals = useTerminals(!!device?.terminal);
  if (!device) return <NotFound />;
  const offline = device.status === "offline";
  const health = offline ? undefined : device.health;
  const cpu = percentage(health?.cpu);
  const memory = percentage(health?.memory);
  const running = formatUptime(health?.uptime);
  const hasMeters = cpu !== undefined || memory !== undefined;
  const hasLastSeen = Number.isFinite(Date.parse(device.lastUsed));
  const displays = device.displays ?? [];
  const hasDetails = hasMeters || device.details.length > 0 || !!running || displays.length > 0 || (offline && hasLastSeen);
  return (
    <AppShell crumbs={[{ label: "Devices", href: "/devices" }, { label: device.name }]}>
      <DeviceHeader device={device} tab="overview" />
      <PermissionPromptCode device={device} />
      <DeviceActivity device={device} terminals={terminals} />
      {device.manages && <PeopleWithAccess device={device} />}
      {hasDetails && <section className="grid min-w-0 content-start gap-2.5">
        <Text as="h2" variant="heading">Details</Text>
        <Card>
          {hasMeters && (
            <div className="grid gap-x-6 gap-y-4 px-5 py-4 sm:grid-cols-2">
              {cpu !== undefined && <HealthMeter label="Processor in use" value={cpu} />}
              {memory !== undefined && <HealthMeter label="Memory in use" value={memory} />}
            </div>
          )}
          {offline && hasLastSeen && <Detail label="Last seen"><LocalTimestamp timestamp={device.lastUsed} /></Detail>}
          {device.details.map(([key, value]) => <Detail key={key} label={key}>{value}</Detail>)}
          {running && <Detail label="Running for">{running}</Detail>}
          {displays.length > 0 && (
            <Detail label="Displays">
              <ul className="space-y-1.5 text-right">
                {displays.map(display => (
                  <li key={display.id}>
                    {display.label}
                    {display.resolution && <span className="text-kumo-subtle">, {display.resolution}</span>}
                  </li>
                ))}
              </ul>
            </Detail>
          )}
        </Card>
      </section>}
      {device.activity.length > 0 && (
        <section className="grid min-w-0 content-start gap-2.5">
          <Text as="h2" variant="heading">Recent activity</Text>
          <Card>
            {device.activity.map(([text, when], i) => (
              <Row key={text + when + i} className="flex-wrap justify-between gap-y-1 text-base">
                <span>{text}</span>
                {Number.isFinite(Date.parse(when)) && (
                  <span className="text-kumo-subtle"><LocalTimestamp timestamp={when} /></span>
                )}
              </Row>
            ))}
          </Card>
        </section>
      )}
    </AppShell>
  );
}

export function DeviceFilesPage({ id }: { id: string }) {
  const device = useStore((s) => s.devices.find((d) => d.id === id));
  const allowed = !!device?.manages || device?.fileTransfer === true;
  if (!device) return <NotFound />;
  if (!allowed) return <DeviceOverviewPage id={id} />;
  return (
    <AppShell crumbs={[{ label: "Devices", href: "/devices" }, { label: device.name }, { label: "Files" }]}>
      <DeviceHeader device={device} tab="files" />
      <FileManager key={device.id} id={device.id} name={device.name} />
    </AppShell>
  );
}

// Video and sound settings most people never touch. The display is chosen while connected, and hidden-tab handling is
// automatic, so neither has a control here.
const advancedFields: Field[] = deviceFields
  .filter(f => !["displayId", "focus_throttle", "mute_host_audio"].includes(f.key))
  .map(f => ({ ...f, section: f.section === "Sound" ? "Sound" : "Video" }));

export function DeviceSettingsPage({ id }: { id: string }) {
  const device = useStore((s) => s.devices.find((d) => d.id === id));
  const viewer = useStore(s => s.sessionSettings[id] ?? s.sessionDefaults);
  const [draft, setDraft] = useState<DeviceSettings | undefined>(device && normalizeSettings(defaultDeviceSettings, device.settings));
  const [policy, setPolicy] = useState<PolicyValues | undefined>(device && policyValues(device));
  const savedNotify = !!device?.organization?.notify;
  const [notify, setNotify] = useState(savedNotify);
  const [saving, setSaving] = useState(false);
  const [decoders, setDecoders] = useState<DecoderReport>();
  useEffect(() => {
    let live = true;
    void decoderReport(Math.round(innerWidth * devicePixelRatio), Math.round(innerHeight * devicePixelRatio),
      viewer.stream_fps || 60, viewer.stream_bitrate).then(report => { if (live) setDecoders(report); });
    return () => { live = false; };
  }, [viewer.stream_fps, viewer.stream_bitrate]);
  useEffect(() => {
    setDraft(device && normalizeSettings(defaultDeviceSettings, device.settings));
  }, [device?.id, device?.settings]);
  useEffect(() => setNotify(savedNotify), [device?.id, savedNotify]);
  useEffect(() => setPolicy(device && policyValues(device)), [device?.id, device?.policy]);
  if (!device || !draft || !policy) return <NotFound />;
  if (!device.manages) return <DeviceOverviewPage id={id} />;

  const color = colorCapabilities(draft, device.health?.codecs, decoders);
  const colorReason = (host: boolean, browser: boolean, feature: string) =>
    !device.health?.codecs ? device.status === "offline" ? "Turn the device on to check what it can do." : "The device hasn't reported what it can do yet."
      : !host ? `The selected encoder and codec cannot stream ${feature}.`
      : !decoders ? "Checking browser support."
      : !browser ? `This browser cannot decode ${feature}.` : undefined;
  const colorReasons = {
    hdr_enabled: colorReason(color.hdrHost.length > 0, color.hdr.length > 0, "HDR"),
    chroma_444_enabled: colorReason(color.chromaHost, color.chroma, "4:4:4 video"),
  };
  const saved = normalizeSettings(defaultDeviceSettings, device.settings);
  const savedPolicy = policyValues(device);
  const deviceChanged = (Object.keys(draft) as (keyof DeviceSettings)[]).some((k) => draft[k] !== saved[k]);
  const policyChanged = (Object.keys(policy) as PolicyKey[]).some(k => policy[k] !== savedPolicy[k]);

  async function save() {
    if (!device || !draft || !policy) return;
    setSaving(true);
    let ok = true;
    if (deviceChanged) ok = (await actions.saveDeviceSettings(device.id, draft, device.name, true)) && ok;
    if (policyChanged) ok = (await actions.saveDevicePolicy(device.id, policyFrom(policy), true)) && ok;
    if (notify !== savedNotify)
      ok = (await actions.editDevice(device.id, device.name, device.type, { group: "", notes: "", ...device.organization, notify }, true)) && ok;
    setSaving(false);
    if (ok) toasts.add({ title: "Settings saved", timeout: 5000 });
  }

  return (
    <AppShell crumbs={[{ label: "Devices", href: "/devices" }, { label: device.name, href: `/devices/${device.id}` }, { label: "Settings" }]}>
      <DeviceHeader device={device} tab="settings" />
      <div className="grid w-full max-w-[800px] grid-cols-[minmax(0,1fr)] gap-8">
        <SettingsSection title="General">
          <SettingRow label="Name and icon">
            <Button onClick={() => openDialog("edit-device", { deviceId: device.id })}>Edit</Button>
          </SettingRow>
          <DeviceExpiry device={device} />
          <SettingRow label="Require session approval" tip="A device manager must approve each connection.">
            <Switch aria-label="Require session approval" checked={policy.requireApproval} onCheckedChange={on => setPolicy(p => p && { ...p, requireApproval: on })} />
          </SettingRow>
          <SettingRow label="Mute the device while connected">
            <Switch aria-label="Mute the device while connected" checked={draft.mute_host_audio} onCheckedChange={on => setDraft(d => d && { ...d, mute_host_audio: on })} />
          </SettingRow>
          <SettingRow label="Online and offline alerts" tip={device.owns ? "Show a pop-up when this device goes offline or comes back. The bell always lists these changes." : "Show a pop-up when this device goes offline or comes back."}>
            <Switch aria-label="Online and offline alerts" checked={notify} onCheckedChange={setNotify} />
          </SettingRow>
        </SettingsSection>
        <AdvancedSection>
          <ScopeSettings fields={advancedFields} gpus={device.health?.codecs?.gpus} disabledReasons={colorReasons} values={draft}
            onChange={(k, v) => setDraft(d => d && { ...d, [k]: v })} defaults={defaultDeviceSettings} onResetMany={entries => setDraft(d => d && { ...d, ...entries })} />
          <DevicePolicySettings values={policy} onChange={(key, on) => setPolicy(p => p && { ...p, [key]: on })} />
        </AdvancedSection>
        <div className="flex justify-end border-t border-kumo-line pt-4">
          <Button variant="secondary-destructive" onClick={() => openDialog("remove", { deviceId: device.id })}>Remove device</Button>
        </div>
        <SaveBar dirty={deviceChanged || policyChanged || notify !== savedNotify} saving={saving}
          onSave={() => void save()}
          onDiscard={() => { setDraft(saved); setPolicy(savedPolicy); setNotify(savedNotify); }} />
      </div>
    </AppShell>
  );
}
