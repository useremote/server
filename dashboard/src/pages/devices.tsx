import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Text } from "@cloudflare/kumo/components/text";
import { DesktopIcon, DownloadSimpleIcon, LaptopIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import type { Device, OtherDevice } from "../lib/types";
import { AppLink, navigate, useLocation } from "../lib/router";
import { actions, openDialog, useStore } from "../lib/store";
import { isAdmin } from "../lib/access";
import { deviceIcon } from "../lib/icons";
import { Card, DashboardRefreshButton, LocalTimestamp, PinToggle, RowAction, SearchInput, SectionTitle, StatusBadge } from "../components/common";
import { DeviceMenu } from "../components/dialogs";
import { AppShell } from "../components/shell";
import { DeviceAction } from "../components/device-action";
import { DeviceActivity, useTerminals } from "../components/device-activity";
import { HOST_DOWNLOAD } from "../components/pairing-setup";

/** A search box is only worth its space once the list is long. */
const SEARCH_FROM = 6;

function setSearch(value: string) {
  navigate(value ? `/devices?q=${encodeURIComponent(value)}` : "/devices", { replace: true });
}

export function DevicesPage() {
  const admin = useStore(s => isAdmin(s.me));
  const devices = useStore(s => s.devices);
  const others = useStore(s => s.otherDevices);
  const sessions = useStore(s => s.sessions);
  const mayAdd = useStore(s => s.mayAddDevices);
  const terminals = useTerminals(admin || devices.some(d => d.terminal));
  const q = useLocation().query.get("q") ?? "";
  const filtered = devices.filter(d => !q || [d.name, d.os, d.address].some(v => v.toLowerCase().includes(q.toLowerCase())));

  // Each row says its own state, so the page's heading says only what waits for an answer.
  const waiting = sessions.filter(s => s.pending && !s.waitingForComputer).length;

  return (
    <AppShell crumbs={[{ label: "Devices" }]}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="grid gap-1.5">
          <Text as="h1" variant="heading" size="lg" DANGEROUS_className="text-2xl leading-8">Devices</Text>
          {waiting > 0 && <Text variant="secondary">{waiting} waiting for your approval</Text>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DashboardRefreshButton />
          {mayAdd && (
            <Button id="add-computer" variant="primary" icon={<PlusIcon />} onClick={() => openDialog("add-device")}>
              Add device
            </Button>
          )}
        </div>
      </div>
      {(devices.length >= SEARCH_FROM || q) && <SearchInput label="Search devices" value={q} onChange={setSearch} className="w-full sm:w-72" />}

      <Card>
        {devices.length === 0 ? (
          <Empty
            size="sm"
            icon={<DesktopIcon size={32} className="text-kumo-inactive" />}
            title="No devices yet"
            description={mayAdd ? "Install Remote Connect on the computer you want to use."
              : admin ? "Ask the Owner to add a device or share one with you." : "Ask an Admin to share a device with you."}
            contents={mayAdd ? (
              <div className="grid justify-items-center gap-4">
                <div className="flex flex-wrap justify-center gap-2">
                  <Button icon={<DesktopIcon />} onClick={() => openDialog("add-device", { where: "this" })}>
                    This computer
                  </Button>
                  <Button icon={<LaptopIcon />} onClick={() => openDialog("add-device", { where: "another" })}>
                    Another computer
                  </Button>
                </div>
                <a className="flex items-center gap-1.5 text-base text-kumo-link hover:underline" href={HOST_DOWNLOAD} target="_blank" rel="noreferrer">
                  <DownloadSimpleIcon aria-hidden />Download Remote Connect
                </a>
              </div>
            ) : undefined}
            className="py-12"
          />
        ) : filtered.length === 0 ? (
          <Empty size="sm" icon={<DesktopIcon size={32} className="text-kumo-inactive" />} title="No devices match"
            contents={<Button onClick={() => setSearch("")}>Clear search</Button>} className="py-12" />
        ) : (
          <ul className="divide-y divide-kumo-line" data-motion-list="">
            {filtered.map(d => <DeviceRow key={d.id} device={d} terminals={terminals} />)}
          </ul>
        )}
      </Card>
      {others.length > 0 && <OtherDevices devices={others} terminals={terminals} />}
    </AppShell>
  );
}

function Status({ device }: { device: Pick<Device, "status" | "health"> & { lastUsed?: string } }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      <StatusBadge device={device} />
      {device.status === "offline" && device.lastUsed && Number.isFinite(Date.parse(device.lastUsed)) && (
        <span className="text-base text-kumo-subtle">Last seen <LocalTimestamp timestamp={device.lastUsed} inline /></span>
      )}
    </div>
  );
}

function DeviceRow({ device: d, terminals }: { device: Device; terminals: ReturnType<typeof useTerminals> }) {
  const Icon = deviceIcon(d.type);
  return (
    // Name and actions share a line; who is connected runs the full width under them, so phones keep it readable.
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 px-3 py-3 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-x-3 sm:px-4">
      <span className="hidden h-6.5 items-center self-start text-base sm:flex"><Icon size={16} className="text-kumo-subtle" aria-hidden /></span>
      <div className="grid min-w-0 justify-items-start gap-0.5">
        <div className="flex min-w-0 max-w-full items-center gap-1">
          <AppLink href={`/devices/${d.id}`} className="min-w-0 text-base font-medium text-kumo-default [overflow-wrap:anywhere] hover:underline rounded-sm pointer-coarse:-my-2.5 pointer-coarse:py-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-brand">
            {d.name}
          </AppLink>
          <span className="hidden shrink-0 sm:inline-flex"><PinToggle pinned={d.pinned} name={d.name} onToggle={() => actions.togglePin(d.id)} /></span>
        </div>
        {!d.owns && d.owner && <span className="text-base text-kumo-subtle">Owned by {d.owner.name}</span>}
        {d.expiresAt && <span className="text-base text-kumo-subtle" data-testid="device-expires">Paired until <LocalTimestamp timestamp={d.expiresAt} /></span>}
        <Status device={d} />
      </div>
      <div className="flex items-start justify-end gap-1 sm:gap-2">
        <DeviceAction device={d} />
        <DeviceMenu device={d} />
      </div>
      <div className="col-span-2 empty:hidden sm:col-start-2"><DeviceActivity device={d} terminals={terminals} /></div>
    </li>
  );
}

/** The server Owner sees every device on the server, and may remove one or end its sessions, but not open it. */
function OtherDevices({ devices, terminals }: { devices: OtherDevice[]; terminals: ReturnType<typeof useTerminals> }) {
  return (
    <section className="grid gap-3" aria-labelledby="other-devices">
      <SectionTitle id="other-devices" title="Other devices" tip="You can remove these devices, but you can't connect to them." />
      <Card>
        <ul className="divide-y divide-kumo-line">
          {devices.map(d => {
            const Icon = deviceIcon(d.type);
            return (
              <li key={d.id} className="flex items-center gap-3 px-4 py-3">
                <span className="hidden h-lh shrink-0 items-center self-start text-base sm:flex"><Icon size={16} className="text-kumo-subtle" aria-hidden /></span>
                <div className="grid min-w-0 flex-1">
                  <span className="text-base text-kumo-default [overflow-wrap:anywhere]">{d.name}</span>
                  <span className="text-base text-kumo-subtle">Owned by {d.owner.name}</span>
                  <Status device={d} />
                  <DeviceActivity device={{ id: d.id, name: d.name, manages: false }} terminals={terminals} />
                </div>
                <RowAction label={`Remove ${d.name}`} tip="Remove device" icon={<TrashIcon className="text-kumo-danger" />} onClick={() => openDialog("remove", { deviceId: d.id })} />
              </li>
            );
          })}
        </ul>
      </Card>
    </section>
  );
}
