import { Input } from "@cloudflare/kumo/components/input";
import { useMemo, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { ClockCounterClockwiseIcon, FunnelSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import type { Access, AuditEvent, HistoryEntry } from "../lib/types";
import { navigate } from "../lib/router";
import { actions, useStore } from "../lib/store";
import { formatDateTime } from "../lib/clock";
import { isAdmin, isOwner } from "../lib/access";
import { Card, ConfirmDialog, LocalTimestamp, PageHeader, RowAction, SearchInput, cx } from "../components/common";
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

/** Only what went wrong stands out. */
const wentWrong = /\b(failed|refused|couldn't|blocked|not allowed)\b/i;

/** The event types each view lists. The server sorts events into the two kinds. */
const tagChoices: Record<EventKind, Record<string, string>> = {
  activity: { all: "All activity", Session: "Session", Device: "Device" },
  security: { all: "All security", "Sign-in": "Sign-in", Pairing: "Pairing", Invite: "Invite", User: "User", Settings: "Settings", Power: "Power", Files: "Files", Terminal: "Terminal", History: "History" },
};

const modeLabel: Record<Access | "", string> = { full: "Administrative", user: "Control", view: "View only", "": "Not recorded" };

const emptyText: Record<Tab, string> = { sessions: "No past connections yet", activity: "No activity yet", security: "No security events yet" };

function NoRows({ empty, tab, onClear }: { empty: boolean; tab: Tab; onClear: () => void }) {
  return empty ? (
    <Empty size="sm" icon={<ClockCounterClockwiseIcon size={32} className="text-kumo-inactive" />} title={emptyText[tab]} className="py-12" />
  ) : (
    <Empty size="sm" icon={<ClockCounterClockwiseIcon size={32} className="text-kumo-inactive" />} title="Nothing matches these filters"
      contents={<Button onClick={onClear}>Clear filters</Button>} className="py-12" />
  );
}

/** Between the filters and the list: how many match them, and what can be done with the list. */
function ListBar({ count, noun, clear, onExport, onClear }: { count: number; noun: string; clear?: string; onExport: () => void; onClear: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-auto text-base text-kumo-subtle">{count} {count === 1 ? noun : noun + "s"}</span>
      <Button disabled={count === 0} onClick={onExport}>Export CSV</Button>
      {clear && <Button variant="secondary-destructive" onClick={onClear}>{clear}</Button>}
    </div>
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
  const [device, setDevice] = useState("all");
  const [reason, setReason] = useState("all");
  const [person, setPerson] = useState("all");
  const [mode, setMode] = useState("all");
  const [deleting, setDeleting] = useState<HistoryEntry | null>(null);
  const [clearing, setClearing] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilters = [device !== "all", reason !== "all", !!day, person !== "all", mode !== "all"].filter(Boolean).length;
  const clearFilters = () => { setSearch(""); setDay(""); setDevice("all"); setReason("all"); setPerson("all"); setMode("all"); };
  const people = [...new Set(history.map((h) => h.user))].sort((a, b) => a.localeCompare(b));
  const options = (field: "device" | "result", label: string) => [
    { value: "all", label }, ...[...new Set(history.map(h => h[field]).filter(Boolean))].sort().map(value => ({ value, label: value })),
  ];
  const start = day ? new Date(day + "T00:00:00") : null;
  const end = start && new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const rows = history.filter(
    (h) => (device === "all" || device === h.device) && (reason === "all" || reason === h.result) &&
      (!start || !end || (Date.parse(h.started) >= +start && Date.parse(h.started) < +end)) &&
      (person === "all" || h.user === person) && (mode === "all" || h.access === mode) && includes([h.device, h.user, h.client, h.result], search),
  );
  return (
    <>
      {history.length > 0 && <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput label="Search past connections" value={search} onChange={setSearch} className="min-w-0 flex-1 basis-52 sm:w-56 sm:flex-none sm:basis-auto" />
          <FilterToggle open={filtersOpen} onChange={setFiltersOpen} active={activeFilters} />
          <div className={cx("w-full flex-wrap items-center gap-2 sm:contents", filtersOpen ? "flex" : "hidden")}>
          <Select aria-label="Device" className="w-36" items={options("device", "All devices")} value={device} onValueChange={v => setDevice(v ?? "all")} />
          <Select aria-label="Disconnect reason" className="w-40" items={options("result", "All reasons")} value={reason} onValueChange={v => setReason(v ?? "all")} />
          <Input aria-label="Date" type="date" value={day} onChange={e => setDay(e.currentTarget.value)} />
          {owner && (
            <Select
              aria-label="Person"
              className="w-36 shrink-0"
              value={person}
              onValueChange={(v) => setPerson(v as string)}
              items={{ all: "Everyone", ...Object.fromEntries(people.map((p) => [p, p])) }}
            />
          )}
          <Select
            aria-label="Access"
            className="w-36 shrink-0"
            value={mode}
            onValueChange={(v) => setMode(v as string)}
            items={{ all: "Any access", full: modeLabel.full, user: modeLabel.user, view: modeLabel.view, "": modeLabel[""] }}
          />
          </div>
        </div>
        <ListBar count={rows.length} noun="connection" onExport={() => exportSessions(rows)} clear={mayDelete ? "Clear history" : undefined} onClear={() => setClearing(true)} />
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
                  <Table.Head>Access</Table.Head>
                  <Table.Head>Started</Table.Head>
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
                    <Table.Cell title={h.device}><span className="block max-w-28 truncate">{h.device}</span></Table.Cell>
                    <Table.Cell title={h.user}><span className="block max-w-28 truncate">{h.user}</span></Table.Cell>
                    <Table.Cell>
                      <span className={h.access ? undefined : "text-kumo-subtle"}>{modeLabel[h.access]}</span>
                    </Table.Cell>
                    <Table.Cell>
                      <span className="text-kumo-subtle"><LocalTimestamp timestamp={h.started} /></span>
                    </Table.Cell>
                    <Table.Cell title={h.ended && `Ended ${formatDateTime(h.ended)}`}>{h.duration}</Table.Cell>
                    <Table.Cell>
                      <span className="block text-kumo-subtle sm:min-w-20 sm:whitespace-normal">{h.client}</span>
                    </Table.Cell>
                    <Table.Cell>
                      <span className="block sm:min-w-28 sm:whitespace-normal">{h.result}</span>
                    </Table.Cell>
                    {mayDelete && (
                      <Table.Cell className="text-right">
                        <RowAction label={`Delete the ${h.device} connection of ${formatDateTime(h.started)} from history`} tip="Delete from history"
                          icon={<TrashIcon className="text-kumo-danger" />} onClick={() => setDeleting(h)} />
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
          deleting && `The ${deleting.device} connection by ${deleting.user}, started ${formatDateTime(deleting.started)}, is deleted for good. This action goes in the security log.`
        }
        confirm="Delete connection"
        onConfirm={() => deleting && void actions.deleteHistorySession(deleting.id)}
      />
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear past connections?"
        description={`All ${history.length} past ${history.length === 1 ? "connection is" : "connections are"} deleted for good, including any hidden by filters. Active connections and events stay. This action goes in the security log.`}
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
const eventText = (text: string) => text.replace(/^(?:Owner|Member) signed in$/, "Signed in").replace(/^Member sign-in code refused$/, "Sign-in code refused").replace(/^(?:Owner|Account) re-verified$/, "Confirmed who they are")
  .replace(/^Session history cleared$/, "Past connections cleared").replace(/^Emergency lock turned (on|off)$/, (_, on) => (on === "on" ? "Remote Connect stopped" : "Remote Connect started"));

function Events({ kind, mayDelete }: { kind: EventKind; mayDelete: boolean }) {
  const all = useStore((s) => s.events);
  const events = useMemo(() => all.filter((e) => e.kind === kind).map((e) => ({ ...e, text: eventText(e.text) })), [all, kind]);
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("all");
  const [clearing, setClearing] = useState(false);
  const rows = events.filter((e) => (tag === "all" || e.tag === tag) && includes([e.user, e.tag, e.text, e.target, e.ip], search));
  return (
    <>
      {events.length > 0 && <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput label={`Search ${kind}`} value={search} onChange={setSearch} className="min-w-0 basis-full sm:w-60 sm:basis-auto sm:flex-none" />
          <Select aria-label="Event type" className="w-40 shrink-0" value={tag} onValueChange={(v) => setTag(v as string)} items={tagChoices[kind]} />
        </div>
        <ListBar count={rows.length} noun={kind === "security" ? "security event" : "event"} clear={kind === "activity" && mayDelete ? "Clear activity" : undefined} onClear={() => setClearing(true)}
          onExport={() => download(kind, ["Time", "User", "Event", "Details", "Target", "Source IP"], rows.map((e) => [e.time, e.user, e.tag, e.text, e.target, e.ip]))} />
      </div>}
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear the activity?"
        description={`All ${events.length} activity ${events.length === 1 ? "event is" : "events are"} deleted for good, including any hidden by filters. Past connections and security events stay. This action goes in the security log.`}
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
                    {/* A device's own events name it as the person too. People keep their name when they act on themselves. */}
                    <Table.Cell title={e.user}>{e.user === e.target && e.tag !== "User" && e.tag !== "Invite" ? <span className="text-kumo-subtle">—</span> : <span className="block max-w-28 truncate sm:max-w-44">{e.user}</span>}</Table.Cell>
                    <Table.Cell>
                      <span className="flex items-center gap-2">
                        <Badge variant={wentWrong.test(e.text) ? "warning" : "secondary"}>{e.tag}</Badge>
                        {e.text}
                      </span>
                    </Table.Cell>
                    <Table.Cell title={e.target}><span className="block max-w-44 truncate sm:max-w-60">{e.target}</span></Table.Cell>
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
