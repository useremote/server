// The device's Files tab: a file manager for the computer's own folders, without a stream (lib/files.ts,
// server/files.ts, Remote Connect's src/files.rs). Leaving the page closes it.
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Input } from "@cloudflare/kumo/components/input";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Table } from "@cloudflare/kumo/components/table";
import { Text } from "@cloudflare/kumo/components/text";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import {
  ArrowClockwiseIcon, ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, CaretDownIcon, CaretRightIcon, CaretUpIcon, CheckCircleIcon,
  DesktopIcon, DotsThreeIcon, DownloadSimpleIcon, FolderIcon, FolderPlusIcon, MagnifyingGlassIcon, PencilSimpleIcon, UploadSimpleIcon,
  WarningCircleIcon, XIcon,
} from "@phosphor-icons/react";
import { reasonText } from "@remote/shared/files";
import { call, checkAllowed } from "../lib/remote-backend";
import { FileConnection, uploadName, validSegment, type Conflict, type Entry, type Outcome, type Root, type Transfer, type Where } from "../lib/files";
import { fileTypeIcon, rootIcon } from "../lib/icons";
import { formatBytes } from "../lib/transfer";
import { toasts } from "../lib/store";
import { Card, DialogClose, DismissibleBanner, LocalTimestamp, cx } from "../components/common";

type Availability = { available: boolean; reason?: string; read: boolean; write: boolean; maxBytes: number };
type Phase = "checking" | "unavailable" | "opening" | "ready" | "closed";
type Menu = { entry: Entry; anchor: Element | { getBoundingClientRect: () => DOMRect }; from?: HTMLElement };
type Ask =
  | { kind: "mkdir" }
  | { kind: "rename"; entry: Entry }
  | { kind: "conflict"; name: string; answer: (choice: Conflict | "skip") => void };
type SortKey = "name" | "size" | "modified";
type Sort = { key: SortKey; desc: boolean };
/** One upload or download as the person sees it: waiting its turn, running, or how it ended. */
type Job = {
  id: number; up: boolean; name: string; size: number; at: Where; file?: File;
  state: "queued" | "active" | "done" | "failed" | "stopped"; note?: string;
};

const same = (a: Where | null, b: Where | null) => !!a && !!b && a.root === b.root && a.path.join("/") === b.path.join("/");
const FINISHED_SHOWN = 8;
const finished = (job: Job) => job.state === "done" || job.state === "failed" || job.state === "stopped";
const upOf = (at: Where): Where | null => (at.path.length ? { root: at.root, path: at.path.slice(0, -1) } : null);
const stopUpload = { state: "stopped", note: "The file manager closed" } as const;

/** Bytes per second and what is left, measured from when the data began to move. */
function useRate(t?: Transfer) {
  const start = useRef<{ xid: string; at: number; bytes: number } | undefined>(undefined);
  if (!t || t.phase !== "running") { start.current = undefined; return { rate: 0, left: 0 }; }
  if (start.current?.xid !== t.xid) start.current = { xid: t.xid, at: performance.now(), bytes: t.bytes };
  const seconds = (performance.now() - start.current.at) / 1000;
  const rate = seconds > 0.7 && t.bytes > start.current.bytes ? (t.bytes - start.current.bytes) / seconds : 0;
  return { rate, left: rate ? (t.size - t.bytes) / rate : 0 };
}

const timeLeft = (seconds: number) => (seconds < 90 ? `${Math.max(1, Math.round(seconds))} s left` : `${Math.round(seconds / 60)} min left`);

export function FileManager({ id, name }: { id: string; name: string }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [info, setInfo] = useState<Availability>();
  const [closed, setClosed] = useState("");
  const [roots, setRoots] = useState<Root[]>([]);
  const [can, setCan] = useState({ read: false, write: false });
  const [at, setAt] = useState<Where | null>(null);
  const [trail, setTrail] = useState<{ stack: (Where | null)[]; index: number }>({ stack: [null], index: 0 });
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [problem, setProblem] = useState("");
  const [transfer, setTransfer] = useState<Transfer>();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [menu, setMenu] = useState<Menu>();
  const [ask, setAsk] = useState<Ask>();
  const [dragging, setDragging] = useState(false);
  const [sort, setSort] = useState<Sort>({ key: "name", desc: false });
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState("");
  const [reveal, setReveal] = useState<{ name: string; n: number }>();
  const filterBox = useRef<HTMLInputElement>(null);
  const listBox = useRef<HTMLDivElement>(null);
  const connection = useRef<FileConnection | null>(null);
  const attempt = useRef(0);
  const listing = useRef(0);
  const conflict = useRef<((choice: Conflict | "skip") => void) | undefined>(undefined);
  const queue = useRef<{ id: number; at: Where; file: File }[]>([]);
  const uploading = useRef(false);
  const where = useRef<Where | null>(null);
  where.current = at;
  const picker = useRef<HTMLInputElement>(null);
  const nextJob = useRef(0);
  const { rate, left } = useRate(transfer);

  const addJob = (job: Omit<Job, "id">) => {
    const jobId = ++nextJob.current;
    setJobs(list => {
      const all = [...list, { ...job, id: jobId }];
      const extra = all.filter(finished).length - FINISHED_SHOWN;
      let drop = 0;
      return extra > 0 ? all.filter(j => !(finished(j) && drop++ < extra)) : all;
    });
    return jobId;
  };
  const patchJob = (jobId: number, changes: Partial<Job>) => setJobs(list => list.map(j => (j.id === jobId ? { ...j, ...changes } : j)));
  const dropJob = (jobId: number) => setJobs(list => list.filter(j => j.id !== jobId));
  const settle = (jobId: number, outcome: Outcome) => {
    if (outcome.ok) patchJob(jobId, { state: "done", note: outcome.name });
    else if (outcome.reason === "cancelled") patchJob(jobId, { state: "stopped", note: "Cancelled" });
    else patchJob(jobId, { state: "failed", note: reasonText(outcome.reason) });
  };

  const check = useCallback(async () => {
    try {
      const next = await call<Availability>("GET", `/api/devices/${id}/files`);
      setInfo(next);
      return next;
    } catch (e) {
      setInfo({ available: false, reason: e instanceof Error ? e.message : "Couldn't check this computer.", read: false, write: false, maxBytes: 0 });
    }
  }, [id]);

  const open = useCallback(async () => {
    const mine = ++attempt.current;
    setPhase("opening");
    setClosed("");
    let ticket: string;
    if (!(await checkAllowed(id, "files"))) {
      if (attempt.current !== mine) return;
      setClosed("Your account can't use file transfers on this computer any more.");
      setPhase("closed");
      void check();
      return;
    }
    try {
      ({ ticket } = await call<{ ticket: string }>("POST", `/api/devices/${id}/files`));
    } catch (e) {
      if (attempt.current !== mine) return;
      setClosed(e instanceof Error ? e.message : "Couldn't open the file manager.");
      setPhase("closed");
      void check();
      return;
    }
    if (attempt.current !== mine) return;
    connection.current = new FileConnection(id, ticket, {
      ready: (offered, read, write) => {
        if (attempt.current !== mine) return;
        setRoots(offered);
        setCan({ read, write });
        setPhase("ready");
      },
      closed: reason => {
        if (attempt.current !== mine) return;
        connection.current = null;
        queue.current = [];
        conflict.current?.("skip");
        setAsk(undefined);
        setMenu(undefined);
        setDragging(false);
        setJobs(list => list.map(j => (j.state === "queued" ? { ...j, ...stopUpload } : j)));
        setClosed(reason);
        setPhase("closed");
        void check();
      },
      transfer: setTransfer,
    });
  }, [id, check]);

  // Check, then open when the computer allows it. While it doesn't, keep the reason current.
  useEffect(() => {
    let live = true;
    void check().then(next => {
      if (!live) return;
      if (next?.available) void open();
      else setPhase("unavailable");
    });
    return () => { live = false; };
  }, [check, open]);
  useEffect(() => {
    if (phase !== "unavailable" && phase !== "closed" && phase !== "ready") return;
    let live = true;
    const timer = setInterval(async () => {
      const next = await check();
      if (!live || !next?.available) return;
      if (phase === "unavailable") void open();
      if (phase === "ready") setCan(can => can.read === next.read && can.write === next.write ? can : { read: next.read, write: next.write });
    }, 5000);
    return () => { live = false; clearInterval(timer); };
  }, [phase, check, open]);
  useEffect(() => () => {
    attempt.current++;
    const c = connection.current;
    connection.current = null;
    queue.current = [];
    conflict.current?.("skip");
    c?.close();
  }, []);

  const load = useCallback(async (target: Where | null) => {
    const mine = ++listing.current;
    setProblem("");
    if (!target || !can.read) return setEntries(null);
    const c = connection.current;
    if (!c) return;
    setEntries(null);
    const result = await c.list(target);
    if (mine !== listing.current || c !== connection.current || !same(where.current, target)) return;
    if (typeof result === "string") {
      setProblem(reasonText(result));
      setEntries([]);
    } else {
      setEntries(result.entries);
      setTruncated(result.truncated);
    }
  }, [can.read]);

  useEffect(() => {
    if (phase === "ready") void load(at);
  }, [phase, at, load]);

  /** Moves to a folder (null is the top) and remembers where it came from for Back. */
  const go = (target: Where | null) => {
    if (target ? same(target, at) : !at) return;
    setTrail(t => ({ stack: [...t.stack.slice(0, t.index + 1), target], index: t.index + 1 }));
    setAt(target);
    setFilter("");
    setSelected("");
  };
  const step = (delta: -1 | 1) => {
    const index = trail.index + delta;
    if (index < 0 || index >= trail.stack.length) return;
    setTrail({ ...trail, index });
    setAt(trail.stack[index]!);
    setFilter("");
    setSelected("");
  };
  const goUp = () => at && go(upOf(at));
  const openEntry = (entry: Entry) => at && go({ root: at.root, path: [...at.path, entry.name] });

  /** Uploads one at a time. A taken name asks what to do; nothing is replaced without that choice. */
  const drain = async () => {
    if (uploading.current) return;
    uploading.current = true;
    try {
      for (let item = queue.current.shift(); item; item = queue.current.shift()) {
        const c = connection.current;
        if (!c) { patchJob(item.id, { state: "stopped", note: "The file manager closed" }); break; }
        // Ask first; the server checks again on the transfer itself.
        if (!(await checkAllowed(id, "files"))) {
          const note = "Your account can't use file transfers on this computer any more.";
          patchJob(item.id, { state: "failed", note });
          for (const rest of queue.current.splice(0)) patchJob(rest.id, { state: "failed", note });
          break;
        }
        if (connection.current !== c) { patchJob(item.id, stopUpload); continue; }
        patchJob(item.id, { state: "active" });
        let outcome = await c.upload(item.at, item.file);
        if (connection.current !== c) { patchJob(item.id, stopUpload); continue; }
        if (!outcome.ok && outcome.reason === "exists") {
          const file = item.file;
          patchJob(item.id, { note: "Name already taken" });
          const choice = await new Promise<Conflict | "skip">(answer => {
            conflict.current = answer;
            setAsk({ kind: "conflict", name: uploadName(file.name), answer });
          });
          conflict.current = undefined;
          setAsk(undefined);
          if (connection.current !== c) { patchJob(item.id, stopUpload); continue; }
          if (choice === "skip") { patchJob(item.id, { state: "stopped", note: "Skipped" }); continue; }
          patchJob(item.id, { note: undefined });
          outcome = await c.upload(item.at, item.file, choice);
        }
        settle(item.id, outcome);
        if (same(where.current, item.at)) {
          await load(item.at);
          if (outcome.ok && same(where.current, item.at)) shownAs(outcome.name);
        }
      }
    } finally {
      uploading.current = false;
    }
  };

  const enqueue = (files: FileList | File[] | null | undefined, target = where.current) => {
    if (!files?.length || !target || !can.write) return;
    for (const file of Array.from(files)) {
      const shown = { up: true, name: uploadName(file.name), size: file.size, at: target, file };
      if (file.size > (info?.maxBytes || 256 * 1024 * 1024)) addJob({ ...shown, state: "failed", note: reasonText("too-large") });
      else queue.current.push({ id: addJob({ ...shown, state: "queued" }), at: target, file });
    }
    void drain();
  };

  const download = async (entry: Entry, from = at) => {
    const c = connection.current;
    if (!c || !from) return;
    if (transfer) return toasts.add({ title: reasonText("busy"), timeout: 5000 });
    const jobId = addJob({ up: false, name: entry.name, size: entry.size, at: from, state: "queued" });
    if (!(await checkAllowed(id, "files"))) return patchJob(jobId, { state: "failed", note: "Your account can't use file transfers on this computer any more." });
    patchJob(jobId, { state: "active" });
    settle(jobId, await c.download(from, entry.name));
  };

  const retry = (job: Job) => {
    dropJob(job.id);
    if (job.up && job.file) enqueue([job.file], job.at);
    else if (!job.up) void download({ name: job.name, dir: false, size: job.size, modified: 0 }, job.at);
  };
  const cancelAll = () => {
    for (const item of queue.current.splice(0)) dropJob(item.id);
    connection.current?.cancel();
  };
  const removeQueued = (job: Job) => {
    queue.current = queue.current.filter(item => item.id !== job.id);
    dropJob(job.id);
  };

  /** Selects a new or changed item and scrolls it into view once the folder lists it. */
  const shownAs = (itemName: string) => {
    setSelected(itemName);
    setReveal(r => ({ name: itemName, n: (r?.n ?? 0) + 1 }));
  };
  const openMenu = (entry: Entry, anchor: Menu["anchor"], from?: HTMLElement) => {
    setSelected(entry.name);
    setMenu({ entry, anchor, from });
  };
  const onContext = (entry: Entry) => (e: MouseEvent) => {
    e.preventDefault();
    const { clientX: x, clientY: y } = e;
    openMenu(entry, { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) }, e.currentTarget.querySelector<HTMLElement>("button[aria-haspopup]") ?? undefined);
  };

  const focusFirst = () => {
    const row = listBox.current?.querySelector<HTMLElement>("tr[data-name]");
    if (!row) return;
    row.focus();
    setSelected(row.dataset.name ?? "");
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    enqueue(e.dataTransfer?.files);
  };
  const droppable = phase === "ready" && !!at && can.write && !problem;
  const dragProps = droppable ? {
    onDragOver: (e: DragEvent) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); setDragging(true); } },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); },
    onDrop,
  } : {};

  const rootName = (rid: string) => roots.find(r => r.id === rid)?.name ?? rid;
  const placeName = at ? [rootName(at.root), ...at.path].join("\\") : name;
  const shown = useMemo(() => {
    const term = filter.trim().toLowerCase();
    const sign = sort.desc ? -1 : 1;
    const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    return (entries ?? []).filter(e => !term || e.name.toLowerCase().includes(term)).sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      const by = sort.key === "size" ? a.size - b.size : sort.key === "modified" ? a.modified - b.modified : 0;
      return by ? by * sign : byName(a, b) * (sort.key === "name" ? sign : 1);
    });
  }, [entries, filter, sort]);
  const sortBy = (key: SortKey) => setSort(s => ({ key, desc: s.key === key ? !s.desc : key !== "name" }));

  if (phase === "checking") return <Card className="grid place-items-center px-5 py-12"><Loader /></Card>;
  if (phase === "unavailable" || (phase === "closed" && !info?.available))
    return <Banner variant="alert" title="Files aren't available" description={info?.reason ?? closed} />;

  const ready = phase === "ready";
  const active = jobs.filter(j => !finished(j));
  const folders = (entries ?? []).filter(e => e.dir).length;
  const fileCount = (entries ?? []).length - folders;
  const picked = shown.find(e => e.name === selected);
  const maxMb = Math.round((info?.maxBytes || 256 * 1024 * 1024) / 1024 / 1024);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Text as="h2" variant="heading">Files</Text>
        {ready && at && can.write && !problem && (
          <div className="flex gap-2">
            <Button icon={<FolderPlusIcon />} onClick={() => setAsk({ kind: "mkdir" })}>New folder</Button>
            <Button variant="primary" icon={<UploadSimpleIcon />} onClick={() => picker.current?.click()}>Upload</Button>
          </div>
        )}
      </div>
      <input ref={picker} type="file" multiple className="hidden" tabIndex={-1} aria-hidden onChange={e => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        enqueue(files);
      }} />
      {phase === "closed" && (
        <Banner variant="secondary" title="The file manager closed" description={closed}
          action={<Banner.Action variant="secondary" icon={<ArrowClockwiseIcon />} onClick={() => void open()}>Reopen</Banner.Action>} />
      )}
      <DismissibleBanner show={ready && !can.write} variant="secondary" title="Read only" description="You can browse and download. Someone at the computer can allow changes in Remote Connect, under Clipboard and files." />

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-0.5">
          <Nav label="Back" icon={<ArrowLeftIcon />} disabled={!ready || trail.index === 0} onClick={() => step(-1)} />
          <Nav label="Forward" icon={<ArrowRightIcon />} disabled={!ready || trail.index >= trail.stack.length - 1} onClick={() => step(1)} />
          <Nav label="Up one level" icon={<ArrowUpIcon />} disabled={!ready || !at} onClick={goUp} />
        </div>
        <Path name={name} at={at} rootName={rootName} go={go} />
        {ready && at && can.read && (
          <div className="flex w-full items-center gap-2 sm:w-72 lg:w-80">
            <div className="min-w-0 flex-1">
              <Input ref={filterBox} className="w-full" aria-label="Filter this folder" placeholder="Filter this folder" value={filter} disabled={!entries?.length || !!problem}
                onChange={e => setFilter(e.currentTarget.value)}
                onKeyDown={e => {
                  if (e.key === "Escape" && filter) { e.preventDefault(); setFilter(""); }
                  else if (e.key === "ArrowDown") { e.preventDefault(); focusFirst(); }
                }} />
            </div>
            <Nav label="Refresh folder" icon={<ArrowClockwiseIcon />} onClick={() => void load(at)} />
          </div>
        )}
      </div>

      {jobs.length > 0 && (
        <Transfers jobs={jobs} transfer={transfer} rate={rate} left={left} activeCount={active.length}
          onCancel={cancelAll} onRemove={removeQueued} onRetry={retry} onDismiss={dropJob}
          onClear={() => setJobs(list => list.filter(j => !finished(j)))} />
      )}

      <div {...dragProps} ref={listBox} aria-label={`Contents of ${placeName}`} className="relative">
        {phase === "closed" ? null : phase === "opening" ? (
          <Card><div className="grid place-items-center px-5 py-12"><Loader /></div></Card>
        ) : !at ? (
          <Places roots={roots} onOpen={root => go({ root: root.id, path: [] })} />
        ) : !can.read ? (
          <Banner variant="secondary" title="Browsing is turned off on this computer." />
        ) : entries === null ? (
          <ListSkeleton />
        ) : problem ? (
          <Card>
            <Empty size="sm" icon={<WarningCircleIcon size={32} className="text-kumo-danger" />} title="Can't open this folder" description={problem} className="py-12"
              contents={
                <div className="flex gap-2">
                  {trail.index > 0 && <Button onClick={() => step(-1)} icon={<ArrowLeftIcon />}>Go back</Button>}
                  <Button onClick={() => void load(at)} icon={<ArrowClockwiseIcon />}>Try again</Button>
                </div>
              } />
          </Card>
        ) : entries.length === 0 ? (
          <Card>
            <Empty size="sm" icon={<FolderIcon size={32} className="text-kumo-inactive" />} title="This folder is empty"
              className="py-12"
              contents={can.write ? <Button variant="primary" icon={<UploadSimpleIcon />} onClick={() => picker.current?.click()}>Upload files</Button> : undefined} />
          </Card>
        ) : shown.length === 0 ? (
          <Card>
            <Empty size="sm" icon={<MagnifyingGlassIcon size={32} className="text-kumo-inactive" />} title={`Nothing here matches “${filter.trim()}”`} className="py-12"
              contents={<Button onClick={() => setFilter("")}>Clear filter</Button>} />
          </Card>
        ) : (
          <Card>
            <FolderTable entries={shown} sort={sort} onSort={sortBy} selected={selected} onSelect={setSelected} canRead={can.read} canWrite={can.write}
              busy={!!transfer} onOpen={openEntry} onMenu={openMenu} onContext={onContext} onDownload={entry => void download(entry)}
              onRename={entry => setAsk({ kind: "rename", entry })} onUp={goUp} onBack={() => step(-1)} onForward={() => step(1)}
              filterBox={filterBox} reveal={reveal} />
          </Card>
        )}
        {dragging && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center rounded-xl bg-kumo-base/80 ring-2 ring-kumo-brand">
            <div className="flex items-center gap-2 text-base font-medium text-kumo-default">
              <UploadSimpleIcon size={20} aria-hidden /> Drop to upload to {at!.path.at(-1) ?? rootName(at!.root)}
            </div>
          </div>
        )}
      </div>
      {ready && at && entries && !problem && entries.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 text-sm text-kumo-subtle">
          <span aria-live="polite">
            {[
              filter.trim() ? `${shown.length} of ${entries.length} items` : [folders && `${folders} ${folders === 1 ? "folder" : "folders"}`, fileCount && `${fileCount} ${fileCount === 1 ? "file" : "files"}`].filter(Boolean).join(", "),
              picked && `${picked.name} selected${picked.dir ? "" : `, ${formatBytes(picked.size)}`}`,
            ].filter(Boolean).join(", ")}
            {truncated && ` (first ${entries.length} shown)`}
          </span>
          {can.write && <span>Up to {maxMb} MB per file</span>}
        </div>
      )}

      <DropdownMenu open={!!menu} onOpenChange={o => { if (!o) { menu?.from?.focus(); setMenu(undefined); } }}>
        <DropdownMenu.Content anchor={menu?.anchor} align="start" className="w-56">
          {menu?.entry.dir && <DropdownMenu.Item icon={<FolderIcon />} onClick={() => openEntry(menu.entry)}>Open</DropdownMenu.Item>}
          {menu && !menu.entry.dir && (
            <DropdownMenu.Item icon={<DownloadSimpleIcon />} disabled={!can.read || !!transfer} onClick={() => void download(menu.entry)}>Download</DropdownMenu.Item>
          )}
          {can.write && menu && <DropdownMenu.Item icon={<PencilSimpleIcon />} onClick={() => setAsk({ kind: "rename", entry: menu.entry })}>Rename</DropdownMenu.Item>}
        </DropdownMenu.Content>
      </DropdownMenu>

      <NameDialog ask={ask} placeName={placeName} close={() => setAsk(undefined)} run={async (kind, entry, value) => {
        const c = connection.current;
        if (!c || !at) return reasonText("unavailable");
        const failed = kind === "mkdir" ? await c.mkdir(at, value) : await c.rename(at, entry!.name, value);
        if (failed) return reasonText(failed);
        shownAs(value);
        toasts.add({ title: kind === "mkdir" ? `Made ${value}` : `Renamed to ${value}`, timeout: 5000 });
        void load(at);
      }} />
      <ConflictDialog ask={ask} placeName={placeName} />
    </>
  );
}

function Nav({ label, icon, disabled, onClick }: { label: string; icon: React.ReactNode; disabled?: boolean; onClick: () => void }) {
  return (
    <Tooltip content={label} side="bottom" render={
      <Button variant="ghost" shape="square" aria-label={label} icon={icon} disabled={disabled} onClick={onClick} />
    } />
  );
}

/** Where you are, as an address bar of clickable parts. A deep path folds its middle into one menu. */
function Path({ name, at, rootName, go }: { name: string; at: Where | null; rootName: (id: string) => string; go: (w: Where | null) => void }) {
  const parts: { label: string; to: Where | null }[] = [{ label: name, to: null }];
  if (at) {
    parts.push({ label: rootName(at.root), to: { root: at.root, path: [] } });
    at.path.forEach((label, i) => parts.push({ label, to: { root: at.root, path: at.path.slice(0, i + 1) } }));
  }
  const fold = parts.length > 4;
  const hidden = fold ? parts.slice(1, -2) : [];
  const visible = fold ? [parts[0]!, ...parts.slice(-2)] : parts;
  return (
    <nav aria-label="Folder path" className="flex h-9 min-w-0 flex-1 items-center rounded-lg bg-kumo-base px-2 ring ring-kumo-line">
      <ol className="flex w-full min-w-0 items-center gap-0.5 text-base">
        {visible.map((part, i) => {
          const last = i === visible.length - 1;
          return (
            <li key={part.label + i} className={cx("flex min-w-0 items-center gap-0.5", last && "max-w-[50%] shrink-0")}>
              {i > 0 && <CaretRightIcon size={12} className="shrink-0 text-kumo-inactive" aria-hidden />}
              {fold && i === 1 && (
                <>
                  <DropdownMenu>
                    <DropdownMenu.Trigger render={<Button variant="ghost" size="xs" aria-label="Show the folders in between">…</Button>} />
                    <DropdownMenu.Content align="start" className="w-56">
                      {hidden.map(h => <DropdownMenu.Item key={h.label + h.to!.path.length} icon={<FolderIcon />} onClick={() => go(h.to)}>{h.label}</DropdownMenu.Item>)}
                    </DropdownMenu.Content>
                  </DropdownMenu>
                  <CaretRightIcon size={12} className="shrink-0 text-kumo-inactive" aria-hidden />
                </>
              )}
              {last ? (
                <span aria-current="location" className="truncate px-1.5 font-medium text-kumo-default">{part.label}</span>
              ) : (
                <button type="button" className="flex min-w-0 max-w-40 items-center gap-1.5 truncate rounded px-1.5 py-0.5 text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
                  onClick={() => go(part.to)}>
                  {i === 0 && <DesktopIcon size={16} className="shrink-0" aria-hidden />}
                  <span className="truncate">{part.label}</span>
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** The top level: the computer's drives and known folders. */
function Places({ roots, onOpen }: { roots: Root[]; onOpen: (root: Root) => void }) {
  if (!roots.length) return <Card><Empty size="sm" title="Nothing is shared" description="The computer didn't offer any folders." className="py-12" /></Card>;
  return (
    <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {roots.map(root => {
        const Icon = rootIcon(root.name);
        return (
          <li key={root.id}>
            <button type="button" onClick={() => onOpen(root)}
              className="flex w-full items-center gap-3 rounded-lg bg-kumo-base px-3 py-3 text-left ring ring-kumo-line hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand">
              <span className="grid size-9 shrink-0 place-items-center rounded-md bg-kumo-tint text-kumo-subtle"><Icon size={20} aria-hidden /></span>
              <span className="min-w-0 truncate text-base font-medium">{root.name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function SortHead({ label, k, sort, onSort, className, end }: { label: string; k: SortKey; sort: Sort; onSort: (k: SortKey) => void; className?: string; end?: boolean }) {
  const on = sort.key === k;
  return (
    <Table.Head aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"} className={className}>
      <button type="button" onClick={() => onSort(k)} className={cx("inline-flex items-center gap-1 rounded hover:text-kumo-default", end && "flex-row-reverse", on && "text-kumo-default")}>
        {label}
        {on && (sort.desc ? <CaretDownIcon size={12} aria-hidden /> : <CaretUpIcon size={12} aria-hidden />)}
      </button>
    </Table.Head>
  );
}

/** What a list looks like while a folder is being read: rows in the shape of the real ones. */
function ListSkeleton() {
  const widths = ["w-48", "w-32", "w-56", "w-40", "w-44", "w-36"];
  return (
    <Card>
      <div role="status" aria-label="Loading this folder" className="divide-y divide-kumo-line">
        {widths.map((w, i) => (
          <div key={i} className="flex items-center gap-2.5 px-4 py-3" aria-hidden>
            <span className="size-5 shrink-0 rounded bg-kumo-tint motion-safe:animate-pulse" />
            <span className={cx("h-3.5 rounded bg-kumo-tint motion-safe:animate-pulse", w)} />
          </div>
        ))}
      </div>
    </Card>
  );
}

const coarse = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

function FolderTable({ entries, sort, onSort, selected, onSelect, canRead, canWrite, busy, onOpen, onMenu, onContext, onDownload, onRename, onUp, onBack, onForward, filterBox, reveal }: {
  entries: Entry[];
  sort: Sort;
  onSort: (key: SortKey) => void;
  selected: string;
  onSelect: (name: string) => void;
  canRead: boolean;
  canWrite: boolean;
  busy: boolean;
  onOpen: (entry: Entry) => void;
  onMenu: (entry: Entry, anchor: Element, from: HTMLElement) => void;
  onContext: (entry: Entry) => (e: MouseEvent) => void;
  onDownload: (entry: Entry) => void;
  onRename: (entry: Entry) => void;
  onUp: () => void;
  onBack: () => void;
  onForward: () => void;
  filterBox: RefObject<HTMLInputElement | null>;
  reveal?: { name: string; n: number };
}) {
  const stop = selected && entries.some(e => e.name === selected) ? selected : entries[0]?.name;
  const body = useRef<HTMLTableSectionElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const revealed = useRef(0);
  // A new, renamed or uploaded item scrolls into view once the folder lists it.
  useEffect(() => {
    if (!reveal || revealed.current === reveal.n) return;
    const row = Array.from(body.current?.children ?? []).find(r => (r as HTMLElement).dataset.name === reveal.name);
    if (!row) return;
    revealed.current = reveal.n;
    row.scrollIntoView({ block: "nearest" });
  }, [reveal, entries]);
  const open = (entry: Entry) => (entry.dir ? onOpen(entry) : canRead && !busy ? onDownload(entry) : undefined);
  const keys = (entry: Entry) => (e: KeyboardEvent<HTMLTableRowElement>) => {
    if (e.target !== e.currentTarget) return;
    const row = e.currentTarget;
    const move = (to: Element | null) => {
      if (!(to instanceof HTMLElement)) return;
      e.preventDefault();
      to.focus();
      onSelect(to.dataset.name ?? "");
    };
    if (e.altKey) {
      if (e.key === "ArrowLeft") { e.preventDefault(); return onBack(); }
      if (e.key === "ArrowRight") { e.preventDefault(); return onForward(); }
      if (e.key === "ArrowUp") { e.preventDefault(); return onUp(); }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && filterBox.current) { e.preventDefault(); return filterBox.current.focus(); }
    switch (e.key) {
      case "ArrowDown": return move(row.nextElementSibling);
      case "ArrowUp": return move(row.previousElementSibling);
      case "Home": return move(row.parentElement?.firstElementChild ?? null);
      case "End": return move(row.parentElement?.lastElementChild ?? null);
      case "Enter": e.preventDefault(); return open(entry);
      case "F2": if (canWrite) { e.preventDefault(); onRename(entry); } return;
      case "Backspace": e.preventDefault(); return onUp();
      case "ContextMenu": e.preventDefault(); return onMenu(entry, row, row);
      case "F10": if (e.shiftKey) { e.preventDefault(); onMenu(entry, row, row); } return;
    }
    // Typing a few letters jumps to the item that starts with them, as in Explorer and Finder.
    if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now();
      const t = typed.current;
      t.text = (now - t.at < 900 ? t.text : "") + e.key.toLowerCase();
      t.at = now;
      const rows = Array.from(row.parentElement?.children ?? []) as HTMLElement[];
      const from = t.text.length === 1 ? rows.indexOf(row) + 1 : 0;
      const hit = [...rows.slice(from), ...rows.slice(0, from)].find(r => r.dataset.name?.toLowerCase().startsWith(t.text));
      if (hit) move(hit);
    }
  };
  return (
    <div className="overflow-x-auto">
      <Table>
        <Table.Header>
          <Table.Row>
            <SortHead label="Name" k="name" sort={sort} onSort={onSort} />
            <SortHead label="Size" k="size" sort={sort} onSort={onSort} className="hidden w-28 text-right sm:table-cell" end />
            <SortHead label="Modified" k="modified" sort={sort} onSort={onSort} className="hidden w-48 md:table-cell" />
            <Table.Head className="w-24"><span className="sr-only">Actions</span></Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body ref={body}>
          {entries.map(entry => {
            const Icon = entry.dir ? FolderIcon : fileTypeIcon(entry.name);
            const picked = entry.name === selected;
            return (
              <Table.Row key={entry.name} data-name={entry.name} variant={picked ? "selected" : "default"}
                tabIndex={entry.name === stop ? 0 : -1} className="group/row cursor-default select-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-brand"
                aria-selected={picked}
                onClick={() => { onSelect(entry.name); if (entry.dir && coarse()) onOpen(entry); }} onKeyDown={keys(entry)} onContextMenu={onContext(entry)}
                onDoubleClick={() => open(entry)}>
                <Table.Cell className="py-2!">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon size={20} weight={entry.dir ? "fill" : "regular"} className={cx("shrink-0", entry.dir ? "text-kumo-brand" : "text-kumo-subtle")} aria-hidden />
                    <div className="grid min-w-0">
                      <span className="min-w-0 truncate text-base">{entry.name}</span>
                      {!entry.dir && <span className="text-sm text-kumo-subtle tabular-nums sm:hidden">{formatBytes(entry.size)}</span>}
                    </div>
                  </div>
                </Table.Cell>
                <Table.Cell className="hidden py-2! text-right text-base text-kumo-subtle tabular-nums sm:table-cell">{entry.dir ? "—" : formatBytes(entry.size)}</Table.Cell>
                <Table.Cell className="hidden py-2! text-base text-kumo-subtle md:table-cell">{entry.modified ? <LocalTimestamp timestamp={new Date(entry.modified).toISOString()} /> : "—"}</Table.Cell>
                <Table.Cell className="py-1!">
                  <div className={cx("flex justify-end gap-0.5", !picked && "pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:group-focus-within/row:opacity-100")}>
                    {!entry.dir && canRead && (
                      <Tooltip content="Download" side="top" render={
                        <Button variant="ghost" size="sm" shape="square" aria-label={`Download ${entry.name}`} disabled={busy} icon={<DownloadSimpleIcon />} onClick={() => onDownload(entry)} />
                      } />
                    )}
                    <Button variant="ghost" size="sm" shape="square" aria-haspopup="menu" aria-label={`Actions for ${entry.name}`} icon={<DotsThreeIcon />}
                      onClick={e => onMenu(entry, e.currentTarget, e.currentTarget)} />
                  </div>
                </Table.Cell>
              </Table.Row>
            );
          })}
        </Table.Body>
      </Table>
    </div>
  );
}

/** Every upload and download of this visit: what is running, what waits, and how the rest ended. */
function Transfers({ jobs, transfer, rate, left, activeCount, onCancel, onRemove, onRetry, onDismiss, onClear }: {
  jobs: Job[]; transfer?: Transfer; rate: number; left: number; activeCount: number;
  onCancel: () => void; onRemove: (job: Job) => void; onRetry: (job: Job) => void; onDismiss: (id: number) => void; onClear: () => void;
}) {
  const done = jobs.filter(finished).length;
  return (
    <section aria-label="Transfers" className="overflow-hidden rounded-lg bg-kumo-base ring ring-kumo-line">
      <div className="flex min-h-10 items-center justify-between gap-2 border-b border-kumo-line px-4 py-1.5">
        <h3 className="text-base font-semibold">Transfers{activeCount > 0 && <span className="ml-2 font-normal text-kumo-subtle">{activeCount} in progress</span>}</h3>
        <div className="flex gap-1">
          {activeCount > 1 && <Button size="sm" variant="ghost" onClick={onCancel}>Cancel all</Button>}
          {done > 0 && <Button size="sm" variant="ghost" onClick={onClear}>Clear finished</Button>}
        </div>
      </div>
      <ul className="max-h-72 divide-y divide-kumo-line overflow-y-auto">
        {[...jobs.filter(j => !finished(j)), ...jobs.filter(finished).reverse()].map(job => {
          const live = job.state === "active" && transfer ? transfer : undefined;
          const total = live?.size || job.size;
          const percent = live && total ? Math.min(100, Math.round(live.bytes / total * 100)) : 0;
          const DirIcon = job.up ? ArrowUpIcon : ArrowDownIcon;
          const status = job.state === "queued" ? "Waiting"
            : job.state === "active" ? (
              !live ? (job.note ?? "Starting")
                : live.phase === "waiting" ? (live.up ? "Waiting for the computer" : "Asking the computer")
                : live.phase === "finishing" ? (live.up ? "Saving on the computer" : "Checking and saving")
                : [`${formatBytes(live.bytes)} of ${formatBytes(total)}`, rate ? `${formatBytes(rate)}/s` : "", left ? timeLeft(left) : ""].filter(Boolean).join(", "))
            : job.state === "done" ? [job.up ? "Uploaded" : "Downloaded", job.note && job.note !== job.name ? `as ${job.note}` : "", total ? formatBytes(total) : ""].filter(Boolean).join(", ")
            : job.note ?? "Stopped";
          return (
            <li key={job.id} className="grid gap-1.5 px-4 py-2.5">
              <div className="flex items-center gap-3">
                <span className="grid size-5 shrink-0 place-items-center" aria-hidden>
                  {job.state === "done" ? <CheckCircleIcon size={20} weight="fill" className="text-kumo-success" />
                    : job.state === "failed" ? <WarningCircleIcon size={20} weight="fill" className="text-kumo-danger" />
                    : <DirIcon size={16} className={job.state === "active" ? "text-kumo-brand" : "text-kumo-inactive"} />}
                </span>
                <div className="grid min-w-0 flex-1">
                  <span className="truncate text-base">{job.name}</span>
                  <span className={cx("truncate text-sm tabular-nums", job.state === "failed" ? "text-kumo-danger" : "text-kumo-subtle")} role={job.state === "failed" ? "alert" : undefined}>{status}</span>
                </div>
                {job.state === "active" && <Button size="sm" onClick={onCancel}>Cancel</Button>}
                {job.state === "queued" && <Button size="sm" variant="ghost" shape="square" aria-label={`Remove ${job.name} from the queue`} icon={<XIcon />} onClick={() => onRemove(job)} />}
                {job.state === "failed" && (!job.up || (!!job.file && job.note !== reasonText("too-large"))) && <Button size="sm" onClick={() => onRetry(job)}>Retry</Button>}
                {finished(job) && <Button size="sm" variant="ghost" shape="square" aria-label={`Dismiss ${job.name}`} icon={<XIcon />} onClick={() => onDismiss(job.id)} />}
              </div>
              {live && (
                <div role="progressbar" aria-label={`${job.up ? "Uploading" : "Downloading"} ${job.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
                  className="ml-8 h-1 overflow-hidden rounded-full bg-kumo-tint">
                  <div className="h-full rounded-full bg-kumo-brand" style={{ width: `${percent}%` }} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** New folder and rename: one name, checked here as the computer will check it. */
function NameDialog({ ask, placeName, close, run }: {
  ask?: Ask; placeName: string; close: () => void;
  run: (kind: "mkdir" | "rename", entry: Entry | undefined, value: string) => Promise<string | undefined>;
}) {
  const shown = ask?.kind === "mkdir" || ask?.kind === "rename" ? ask : undefined;
  const [last, setLast] = useState(shown);
  const current = shown ?? last;
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Filled in while rendering, so it never lands after the first keystrokes.
  if (shown && shown !== last) {
    setLast(shown);
    setValue(shown.kind === "rename" ? shown.entry.name : "");
    setError("");
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next = value.trim();
    if (!validSegment(next)) return setError("Use a name Windows allows: no \\ / : * ? \" < > |, and not ending in a dot or space.");
    setBusy(true);
    const failed = await run(current!.kind, current?.kind === "rename" ? current.entry : undefined, next);
    setBusy(false);
    if (failed) setError(failed);
    else close();
  };
  const title = current?.kind === "rename" ? `Rename ${current.entry.name}` : "New folder";
  return (
    <Dialog.Root open={!!shown} onOpenChange={o => { if (!o) close(); }}>
      <Dialog size="base" className="grid gap-6 p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{title}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">In {placeName}. A name that is already taken is refused, never replaced.</Dialog.Description>
        </div>
        <form className="grid gap-6" onSubmit={submit}>
          <Input label="Name" value={value} onChange={e => { setValue(e.currentTarget.value); setError(""); }} maxLength={255} autoFocus error={error || undefined} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!value.trim()}>{current?.kind === "rename" ? "Rename" : "Create folder"}</Button>
          </div>
        </form>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}

/** A file being uploaded has a name that is taken: keep both, replace, or skip. Closing skips. */
function ConflictDialog({ ask, placeName }: { ask?: Ask; placeName: string }) {
  const shown = ask?.kind === "conflict" ? ask : undefined;
  const [last, setLast] = useState(shown);
  if (shown && shown !== last) setLast(shown);
  const current = shown ?? last;
  return (
    <Dialog.Root open={!!shown} onOpenChange={o => { if (!o) shown?.answer("skip"); }}>
      <Dialog size="base" className="grid gap-6 p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{current?.name} is already in {placeName}</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">
            Keep both saves the upload under a new name. Replace overwrites the file on the computer.
          </Dialog.Description>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={() => shown?.answer("skip")}>Skip</Button>
          <Button variant="secondary-destructive" onClick={() => shown?.answer("replace")}>Replace</Button>
          <Button variant="primary" onClick={() => shown?.answer("rename")}>Keep both</Button>
        </div>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}
