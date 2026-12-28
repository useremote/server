import { Input } from "@cloudflare/kumo/components/input";
import { useMemo, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ClockCounterClockwiseIcon, DownloadSimpleIcon, FunnelSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import type { Access, AuditEvent, HistoryEntry } from "../lib/types";
import { navigate } from "../lib/router";
import { actions, useStore } from "../lib/store";
import { formatDateTime } from "../lib/clock";
import { isAdmin, isOwner } from "../lib/access";
import { Card, ConfirmDialog, LocalTimestamp, PageHeader, SearchInput, cx } from "../components/common";
import { AppShell } from "../components/shell";

type Tab = "sessions" | "activity" | "security";
type EventKind = AuditEvent["kind"];

const paths: Record<Tab, string> = { sessions: "/history", activity: "/history/events", security: "/history/security" };

function HistoryTabs({ value, owner }: { value: Tab; owner: boolean }) {
  return (
    <Tabs
      variant="underline"
      value={value}
      onValueChange={(v) => navigate(paths[v as Tab])}
      tabs={[{ value: "sessions", label: "Past connections" }, ...(owner ? [{ value: "activity", label: "Activity" }, { value: "security", label: "Security" }] : [])]}
      listClassName="w-full border-b border-kumo-line"
    />
  );
}

const tagVariant: Record<AuditEvent["tag"], "secondary" | "info" | "warning"> = {
  Invite: "secondary",
  Session: "info",
  Device: "secondary",
  Pairing: "warning",
  "Sign-in": "warning",
  Settings: "secondary",
  User: "secondary",
  History: "warning",
  Power: "warning",
  Files: "warning",
};

/** The event types each view lists. The server sorts events into the two kinds. */
const tagChoices: Record<EventKind, Record<string, string>> = {
  activity: { all: "All activity", Session: "Sessions", Device: "Devices" },
  security: { all: "All security", "Sign-in": "Sign-ins", Pairing: "Pairing", Invite: "Invites", User: "Access", Settings: "Settings", Power: "Power", Files: "Files", History: "History changes" },
};

const modeLabel: Record<Access | "", string> = { full: "Administrative", user: "Control", view: "View only", "": "Not recorded" };

/** What each view lists once there is something, named so an empty view says what will appear there. */
const emptyText: Record<Tab, { title: string; description: string }> = {
  sessions: { title: "No past connections yet", description: "Each connection is listed here after it ends. Connections happening now are on the Devices page." },
  activity: { title: "No activity yet", description: "Connections, devices coming online and other everyday events appear here." },
  security: { title: "No security events yet", description: "Sign-ins, pairing, invitations, permission changes and history changes are recorded here." },
};

function NoRows({ empty, tab, onClear }: { empty: boolean; tab: Tab; onClear: () => void }) {
  return empty ? (
    <Empty size="sm" icon={<ClockCounterClockwiseIcon size={32} className="text-kumo-inactive" />} title={emptyText[tab].title} description={emptyText[tab].description} className="py-12" />
  ) : (
    <Empty size="sm" icon={<ClockCounterClockwiseIcon size={32} className="text-kumo-inactive" />} title="Nothing matches these filters"
      contents={<Button onClick={onClear}>Clear filters</Button>} className="py-12" />
  );
}

/** Below 640px the extra filters wait behind a button, so the list is not pushed off the screen. */
function FilterToggle({ open, onChange, active }: { open: boolean; onChange: (open: boolean) => void; active: number }) {
  return (
    <Button className="sm:hidden" icon={<FunnelSimpleIcon />} aria-expanded={open} onClick={() => onChange(!open)}>
      {active ? `Filters (${active})` : "Filters"}
    </Button>
  );
}

export function HistoryPage({ tab }: { tab: Tab }) {
  const owner = useStore((s) => isAdmin(s.me));
  // Only the Owner may delete from it (server/history.ts).
  const mayDelete = useStore((s) => isOwner(s.me));
  // Members see only their own sessions: the server sends them no events.
  const shown = owner ? tab : "sessions";
  return (
    <AppShell crumbs={[{ label: "History" }]}>
      <PageHeader title="History" />
      <HistoryTabs value={shown} owner={owner} />
      {shown === "sessions" ? <SessionHistory owner={owner} mayDelete={mayDelete} /> : <Events key={shown} kind={shown} mayDelete={mayDelete} />}
    </AppShell>
  );
}

const includes = (values: string[], search: string) => !search || values.some((v) => v.toLowerCase().includes(search.toLowerCase()));

function SessionHistory({ owner, mayDelete }: { owner: boolean; mayDelete: boolean }) {
  const history = useStore((s) => s.history);
  const [search, setSearch] = useState("");
  const [day, setDay] = useState("");
  const [device, setDevice] = useState("");
  const [reason, setReason] = useState("");
  const [person, setPerson] = useState("all");
  const [mode, setMode] = useState("all");
  const [deleting, setDeleting] = useState<HistoryEntry | null>(null);
  const [clearing, setClearing] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilters = [device, reason, day, person !== "all" ? person : "", mode !== "all" ? "mode" : ""].filter(Boolean).length;
  const clearFilters = () => { setSearch(""); setDay(""); setDevice(""); setReason(""); setPerson("all"); setMode("all"); };
  const people = [...new Set(history.map((h) => h.user))].sort((a, b) => a.localeCompare(b));
  const options = (field: "device" | "result", label: string) => [
    { value: "", label }, ...[...new Set(history.map(h => h[field]).filter(Boolean))].sort().map(value => ({ value, label: value })),
  ];
  const start = day ? new Date(day + "T00:00:00") : null;
  const end = start && new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const rows = history.filter(
    (h) => (!device || device === h.device) && (!reason || reason === h.result) &&
      (!start || !end || (Date.parse(h.started) >= +start && Date.parse(h.started) < +end)) &&
      (person === "all" || h.user === person) && (mode === "all" || h.access === mode) && includes([h.device, h.user, h.client, h.result], search),
  );
  return (
    <>
      {history.length > 0 && <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-base text-kumo-subtle">
          {rows.length} {rows.length === 1 ? "connection" : "connections"}
        </span>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <SearchInput label="Search past connections" value={search} onChange={setSearch} className="min-w-0 flex-1 basis-52 sm:w-60 sm:flex-none sm:basis-auto" />
          <FilterToggle open={filtersOpen} onChange={setFiltersOpen} active={activeFilters} />
          <div className={cx("w-full flex-wrap items-center gap-2 sm:contents", filtersOpen ? "flex" : "hidden")}>
          <Select aria-label="Device" className="w-40" items={options("device", "All devices")} value={device} onValueChange={v => setDevice(v ?? "")} />
          <Select aria-label="Disconnect reason" className="w-44" items={options("result", "All reasons")} value={reason} onValueChange={v => setReason(v ?? "")} />
          <Input aria-label="Date" type="date" value={day} onChange={e => setDay(e.currentTarget.value)} />
          {owner && (
            <Select
              aria-label="Person"
              className="w-40 shrink-0"
              value={person}
              onValueChange={(v) => setPerson(v as string)}
              items={{ all: "Everyone", ...Object.fromEntries(people.map((p) => [p, p])) }}
            />
          )}
          <Select
            aria-label="Mode"
            className="w-36 shrink-0"
            value={mode}
            onValueChange={(v) => setMode(v as string)}
            items={{ all: "All modes", full: modeLabel.full, user: modeLabel.user, view: modeLabel.view, "": modeLabel[""] }}
          />
          </div>
          <Button icon={<DownloadSimpleIcon />} disabled={rows.length === 0} onClick={() => exportSessions(rows)}>
            Export CSV
          </Button>
          {mayDelete && (
            <Button variant="secondary-destructive" icon={<TrashIcon />} disabled={history.length === 0} onClick={() => setClearing(true)}>
              Clear history
            </Button>
          )}
        </div>
      </div>}
      <Card>
        {rows.length === 0 ? (
          <NoRows empty={history.length === 0} tab="sessions" onClear={clearFilters} />
        ) : (
          <div className="overflow-x-auto whitespace-nowrap">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Device</Table.Head>
                  <Table.Head>Person</Table.Head>
                  <Table.Head>Mode</Table.Head>
                  <Table.Head>Started</Table.Head>
                  <Table.Head>Ended</Table.Head>
                  <Table.Head>Duration</Table.Head>
                  <Table.Head>Browser</Table.Head>
                  <Table.Head>Result</Table.Head>
                  {mayDelete && (
                    <Table.Head>
                      <span className="sr-only">Actions</span>
                    </Table.Head>
                  )}
                </Table.Row>
              </Table.Header>
              <Table.Body data-motion-list="">
                {rows.map((h) => (
                  <Table.Row key={h.id}>
                    <Table.Cell title={h.device}><span className="block max-w-28 truncate sm:max-w-none">{h.device}</span></Table.Cell>
                    <Table.Cell title={h.user}><span className="block max-w-28 truncate sm:max-w-none">{h.user}</span></Table.Cell>
                    <Table.Cell>
                      <span className={h.access ? undefined : "text-kumo-subtle"}>{modeLabel[h.access]}</span>
                    </Table.Cell>
                    <Table.Cell>
                      <span className="text-kumo-subtle"><LocalTimestamp timestamp={h.started} /></span>
                    </Table.Cell>
                    <Table.Cell><LocalTimestamp timestamp={h.ended} /></Table.Cell>
                    <Table.Cell>{h.duration}</Table.Cell>
                    <Table.Cell>
                      <span className="text-kumo-subtle">{h.client}</span>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge appearance="dot" variant="neutral">
                        {h.result}
                      </Badge>
                    </Table.Cell>
                    {mayDelete && (
                      <Table.Cell className="text-right">
                        <Tooltip
                          content="Delete from history"
                          render={
                            <Button
                              variant="ghost"
                              size="sm"
                              shape="square"
                              aria-label={`Delete the ${h.device} connection of ${formatDateTime(h.started)} from history`}
                              icon={<TrashIcon />}
                              onClick={() => setDeleting(h)}
                            />
                          }
                        />
                      </Table.Cell>
                    )}
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </Card>
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="Delete this connection from history?"
        description={
          deleting && (
            <>
              The {deleting.device} connection by {deleting.user}, started {formatDateTime(deleting.started)}, is deleted for good. Activity and security
              events are kept, and the deletion is recorded as a security event.
            </>
          )
        }
        confirm="Delete connection"
        onConfirm={() => deleting && void actions.deleteHistorySession(deleting.id)}
      />
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear past connections?"
        description={`All ${history.length} past ${history.length === 1 ? "connection is" : "connections are"} deleted for good, including any hidden by filters. Connections happening now, activity and security events are kept, and the clearing is recorded as a security event.`}
        confirm="Clear history"
        onConfirm={() => void actions.clearHistory()}
      />
    </>
  );
}

/**
 * A CSV cell that spreadsheets show as text: control characters are dropped, and a cell that could start a
 * formula (=, +, -, @, tab or carriage return first, after any spaces) gets a leading apostrophe.
 */
export function csvCell(value: string) {
  const plain = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const safe = /^\s*[=+\-@\t\r]/.test(plain) ? "'" + plain : plain;
  return `"${safe.replace(/"/g, '""')}"`;
}

function download(name: string, header: string[], rows: string[][]) {
  // A byte order mark so spreadsheets read the file as UTF-8, and CRLF line ends as RFC 4180 sets out.
  const csv = "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `remote-${name}-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function exportSessions(rows: HistoryEntry[]) {
  download(
    "sessions",
    ["Device", "User", "Mode", "Started", "Ended", "Duration", "Client", "Result"],
    rows.map((h) => [h.device, h.user, modeLabel[h.access], h.started, h.ended, h.duration, h.client, h.result]),
  );
}

/** Records say who signed in by the server's own names for accounts. The person is already in the row. */
const eventText = (text: string) => text.replace(/^(?:Owner|Member) signed in$/, "Signed in").replace(/^Member sign-in code refused$/, "Sign-in code refused").replace(/^(?:Owner|Account) re-verified$/, "Confirmed who they are");

function Events({ kind, mayDelete }: { kind: EventKind; mayDelete: boolean }) {
  const all = useStore((s) => s.events);
  const events = useMemo(() => all.filter((e) => e.kind === kind).map((e) => ({ ...e, text: eventText(e.text) })), [all, kind]);
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("all");
  const [clearing, setClearing] = useState(false);
  const rows = events.filter((e) => (tag === "all" || e.tag === tag) && includes([e.user, e.tag, e.text, e.target, e.ip], search));
  const noun = kind === "security" ? "security event" : "event";
  return (
    <>
      {events.length > 0 && <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-base text-kumo-subtle">
          {rows.length} {rows.length === 1 ? noun : noun + "s"}
        </span>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <SearchInput label={`Search ${kind}`} value={search} onChange={setSearch} className="min-w-0 basis-full sm:w-60 sm:basis-auto sm:flex-none" />
          <Select aria-label="Event type" className="w-40 shrink-0" value={tag} onValueChange={(v) => setTag(v as string)} items={tagChoices[kind]} />
          <Button
            icon={<DownloadSimpleIcon />}
            disabled={rows.length === 0}
            onClick={() => download(kind, ["Time", "User", "Event", "Details", "Target", "Source IP"], rows.map((e) => [e.time, e.user, e.tag, e.text, e.target, e.ip]))}
          >
            Export CSV
          </Button>
          {kind === "activity" && mayDelete && (
            <Button variant="secondary-destructive" icon={<TrashIcon />} disabled={events.length === 0} onClick={() => setClearing(true)}>
              Clear activity
            </Button>
          )}
        </div>
      </div>}
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear the activity?"
        description={`All ${events.length} activity ${events.length === 1 ? "event is" : "events are"} deleted for good, including any hidden by filters. Security events and past connections are kept, and the clearing is recorded as a security event.`}
        confirm="Clear activity"
        onConfirm={() => void actions.clearActivity()}
      />
      <Card>
        {rows.length === 0 ? (
          <NoRows empty={events.length === 0} tab={kind} onClear={() => { setSearch(""); setTag("all"); }} />
        ) : (
          <div className="overflow-x-auto whitespace-nowrap">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Time</Table.Head>
                  <Table.Head>Person</Table.Head>
                  <Table.Head>Event</Table.Head>
                  <Table.Head>Target</Table.Head>
                  <Table.Head>IP address</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body data-motion-list="">
                {rows.map((e) => (
                  <Table.Row key={e.id}>
                    <Table.Cell>
                      <span className="whitespace-nowrap text-kumo-subtle"><LocalTimestamp timestamp={e.time} /></span>
                    </Table.Cell>
                    <Table.Cell title={e.user}><span className="block max-w-28 truncate sm:max-w-none">{e.user}</span></Table.Cell>
                    <Table.Cell>
                      <span className="flex items-center gap-2">
                        <Badge variant={tagVariant[e.tag]}>{e.tag}</Badge>
                        {e.text}
                      </span>
                    </Table.Cell>
                    <Table.Cell>{e.target}</Table.Cell>
                    <Table.Cell>
                      <span className="text-kumo-subtle tabular-nums">{e.ip}</span>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </Card>
    </>
  );
}
