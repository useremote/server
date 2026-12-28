import { Keys } from "@remote/ui/keys";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CommandPalette } from "@cloudflare/kumo/components/command-palette";
import {
  ClockCounterClockwiseIcon,
  GearSixIcon,
  DesktopIcon,
  PlusIcon,
  PowerIcon,
  UserGearIcon,
  UserPlusIcon,
  UsersIcon,
} from "@phosphor-icons/react";
import { deviceStatus } from "./common";
import { navigate } from "../lib/router";
import { deviceIcon } from "../lib/icons";
import { accessLabel, isAdmin, mainAccess } from "../lib/access";
import { getState, openDialog, setState, useStore } from "../lib/store";
import { connectModeUnavailable, startConnect } from "../pages/connect";

interface Item {
  id: string;
  title: string;
  hint: string;
  icon: ReactNode;
  run: () => void;
}
interface Group {
  id: string;
  label: string;
  items: Item[];
}

export function AppCommandPalette() {
  const open = useStore((s) => s.paletteOpen);
  const devices = useStore((s) => s.devices);
  const isOwner = useStore((s) => isAdmin(s.me));
  const [search, setSearch] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setState({ paletteOpen: !getState().paletteOpen });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const groups = useMemo<Group[]>(() => {
    const all: Group[] = [
      {
        id: "devices",
        label: "Devices",
        // One entry per device, at what its Connect button asks for. One that can't be connected to opens its page.
        items: devices.map((d) => {
          const access = mainAccess(d.access);
          const Icon = deviceIcon(d.type);
          if (connectModeUnavailable(d, access)) return {
            id: d.id,
            title: d.name,
            hint: d.status === "offline" || d.health?.enabled === false ? deviceStatus(d) : accessLabel[d.access],
            icon: <Icon size={16} />,
            run: () => navigate(`/devices/${d.id}`),
          };
          return {
            id: d.id,
            title: `Connect to ${d.name}`,
            hint: accessLabel[access],
            // The same icon as the Connect button.
            icon: <PowerIcon size={16} />,
            run: () => startConnect(d.id, access),
          };
        }),
      },
      {
        id: "pages",
        label: "Pages",
        items: [
          { id: "p-devices", title: "Devices", hint: "Page", icon: <DesktopIcon size={16} />, run: () => navigate("/devices") },
          { id: "p-users", title: "Users", hint: "Page", icon: <UsersIcon size={16} />, run: () => navigate("/users") },
          { id: "p-history", title: "History", hint: "Page", icon: <ClockCounterClockwiseIcon size={16} />, run: () => navigate("/history") },
          { id: "p-settings", title: "Settings", hint: "Page", icon: <GearSixIcon size={16} />, run: () => navigate("/settings") },
          { id: "p-auth", title: "Account", hint: "Page", icon: <UserGearIcon size={16} />, run: () => navigate("/settings/account") },
        ],
      },
      {
        id: "actions",
        label: "Actions",
        items: [
          ...(isOwner ? [{ id: "a-add", title: "Add device", hint: "Action", icon: <PlusIcon size={16} />, run: () => openDialog("add-device") }] : []),
          ...(isOwner ? [{ id: "a-invite", title: "Invite someone", hint: "Action", icon: <UserPlusIcon size={16} />, run: () => openDialog("invite") }] : []),
        ],
      },
    ];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.map((g) => ({ ...g, items: g.items.filter((i) => i.title.toLowerCase().includes(q) || i.hint.toLowerCase().includes(q)) })).filter((g) => g.items.length);
  }, [devices, search, isOwner]);

  const close = () => {
    setState({ paletteOpen: false });
    setSearch("");
  };
  const select = (item: Item) => {
    close();
    item.run();
  };

  return (
    <CommandPalette.Root
      open={open}
      onOpenChange={(o) => (o ? setState({ paletteOpen: true }) : close())}
      items={groups}
      value={search}
      onValueChange={setSearch}
      itemToStringValue={(g: Group) => g.label}
      getSelectableItems={(gs: Group[]) => gs.flatMap((g) => g.items)}
      onSelect={(item: Item) => select(item)}
    >
      <CommandPalette.Input placeholder="Search devices, pages and actions" autoComplete="off" spellCheck={false} />
      <CommandPalette.List>
        <CommandPalette.Results>
          {(group: Group) => (
            <CommandPalette.Group key={group.id} items={group.items}>
              <CommandPalette.GroupLabel>{group.label}</CommandPalette.GroupLabel>
              <CommandPalette.Items>
                {(item: Item) => {
                  const label = (
                    <span className="flex w-full items-center gap-3">
                      <span className="text-kumo-subtle">{item.icon}</span>
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      {group.id === "devices" && <span className="shrink-0 text-base text-kumo-subtle">{item.hint}</span>}
                    </span>
                  );
                  return (
                    <CommandPalette.Item key={item.id} value={item} onClick={() => select(item)}>
                      {label}
                    </CommandPalette.Item>
                  );
                }}
              </CommandPalette.Items>
            </CommandPalette.Group>
          )}
        </CommandPalette.Results>
        <CommandPalette.Empty>Nothing matches “{search}”.</CommandPalette.Empty>
      </CommandPalette.List>
      <CommandPalette.Footer>
        <span className="flex items-center gap-2">
          <Keys keys={["↑", "↓"]} />
          <span>Move</span>
        </span>
        <span className="flex items-center gap-2">
          <Keys keys="Enter" />
          <span>Open</span>
        </span>
        <span className="flex items-center gap-2">
          <Keys keys="Esc" />
          <span>Close</span>
        </span>
      </CommandPalette.Footer>
    </CommandPalette.Root>
  );
}
