import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Popover } from "@cloudflare/kumo/components/popover";
import { BellIcon, CursorClickIcon, DesktopIcon, LifebuoyIcon, PlugsConnectedIcon, PlugsIcon, ShieldWarningIcon, UserPlusIcon, XIcon, type Icon } from "@phosphor-icons/react";
import { backend } from "../lib/backend";
import { call } from "../lib/remote-backend";
import { AppLink } from "../lib/router";
import { failed, getState, useStore } from "../lib/store";
import { LocalTimestamp, cx } from "./common";
import { PromptPicture } from "./permission-prompts";

/** dashboard/server/notifications.ts Note, as the page sees it. */
export type Note = {
  id: string; key?: string; kind: "assistance" | "approval" | "device" | "control" | "presence" | "security";
  title: string; body?: string; deviceId?: string; ref?: string;
  state: "info" | "pending" | "completed" | "denied" | "expired"; createdAt: number; read: boolean; by?: string;
};
type Feed = { items: Note[]; unread: number };

const stateLabel: Partial<Record<Note["state"], [string, "success" | "error" | "neutral" | "warning"]>> = {
  pending: ["Waiting", "warning"], completed: ["Done", "success"], denied: ["Denied", "error"], expired: ["Expired", "neutral"],
};
const labelOf = (note: Note) => note.state === "completed" && note.kind === "approval" && note.by ? ["Approved", "success"] as const : stateLabel[note.state];
const ICONS: Record<Note["kind"], Icon> = {
  assistance: LifebuoyIcon, approval: UserPlusIcon, device: DesktopIcon, control: CursorClickIcon, presence: PlugsConnectedIcon, security: ShieldWarningIcon,
};
/** A Windows permission prompt on a device this person owns. */
const isPrompt = (note: Note) => !!note.key?.startsWith("uac:") && !!note.deviceId;
const isAccount = (note: Note) => !!note.key?.startsWith("account:");
const iconOf = (note: Note) => isPrompt(note) ? ShieldWarningIcon : note.kind === "presence" && note.title.endsWith(" is offline") ? PlugsIcon : ICONS[note.kind] ?? BellIcon;
/** The server keeps a request until it is answered or over, so it has no x. */
const needsAnswer = (note: Note) => note.state === "pending" && note.kind === "approval";

/** Leads to what the notification is about, while there is something to open. */
function Title({ note, strong, onOpen }: { note: Note; strong: boolean; onOpen: () => void }) {
  const device = useStore(s => s.devices.some(d => d.id === note.deviceId));
  const href = isAccount(note) ? "/users" : device ? `/devices/${note.deviceId}` : undefined;
  const className = cx("text-base text-kumo-default [overflow-wrap:anywhere]", strong && "font-medium");
  return href
    ? <AppLink href={href} onClick={onOpen} className={cx(className, "rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none")}>{note.title}</AppLink>
    : <span className={className}>{note.title}</span>;
}

/** The header bell: what needs this person's attention, kept by the server and pushed as it changes. */
export function NotificationBell() {
  const [feed, setFeed] = useState<Feed>({ items: [], unread: 0 });
  const [open, setOpen] = useState(false);
  const [acting, setActing] = useState<string>();
  /** Unread when the list opened, or new since. They stay marked until it closes. */
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  /** Deleted here, so an answer that is still on its way doesn't bring them back. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const panel = useRef<HTMLDivElement>(null);
  const focusNext = useRef<number | undefined>(undefined);

  useEffect(() => {
    let source: EventSource | undefined;
    let alive = true;
    call<Feed>("GET", "/api/notifications").then(next => { if (alive) setFeed(next); }, () => {});
    if (typeof EventSource !== "undefined") {
      source = new EventSource("/api/notifications/stream");
      source.addEventListener("notifications", event => {
        try { setFeed(JSON.parse((event as MessageEvent<string>).data) as Feed); } catch { /* ignored */ }
      });
    }
    return () => { alive = false; source?.close(); };
  }, []);

  // What waits for an answer comes first, then the newest.
  const items = feed.items.filter(n => !gone.has(n.id)).sort((a, b) => Number(needsAnswer(b)) - Number(needsAnswer(a)) || b.createdAt - a.createdAt);
  const unread = items.filter(n => !n.read).length;
  const deletable = items.filter(n => !needsAnswer(n));

  const markRead = (ids: string[]) => {
    if (!ids.length) return;
    call<Feed>("POST", "/api/notifications/read", { ids }).then(setFeed, () => {});
  };
  // Showing an item reads it, except a request that still waits for an answer.
  useEffect(() => {
    if (!open) return;
    const seen = items.filter(n => !n.read);
    if (!seen.length) return;
    setFresh(old => new Set([...old, ...seen.map(n => n.id)]));
    markRead(seen.filter(n => n.state !== "pending").map(n => n.id));
  }, [open, feed]);
  const openChange = (next: boolean) => {
    setOpen(next);
    if (!next) setFresh(new Set());
  };

  const forget = async (ids: string[], request: () => Promise<Feed>) => {
    setGone(old => new Set([...old, ...ids]));
    try {
      setFeed(await request());
    } catch (e) {
      setGone(old => new Set([...old].filter(id => !ids.includes(id))));
      failed(ids.length === 1 ? "Couldn't delete the notification" : "Couldn't delete the notifications", e);
    }
  };
  const remove = (note: Note) => {
    focusNext.current = deletable.indexOf(note);
    void forget([note.id], () => call<Feed>("DELETE", `/api/notifications/${note.id}`));
  };
  const clear = () => {
    focusNext.current = 0;
    void forget(deletable.map(n => n.id), () => call<Feed>("DELETE", "/api/notifications"));
  };
  // The button that was pressed is gone with its row: the next row's x takes the focus, or the one before, or the panel's own x.
  useLayoutEffect(() => {
    const at = focusNext.current;
    if (at === undefined) return;
    focusNext.current = undefined;
    const left = panel.current?.querySelectorAll<HTMLElement>("[data-delete]") ?? [];
    (left[Math.min(at, left.length - 1)] ?? panel.current?.querySelector<HTMLElement>("[data-close]"))?.focus();
  }, [gone]);

  const act = async (note: Note, approve: boolean) => {
    if (!note.ref || acting) return;
    setActing(note.id);
    try {
      if (isAccount(note)) {
        // The same request the Users page lists: a whole account, or one grant of it.
        const ref = note.ref;
        const userId = getState().users.find(u => u.grants?.some(g => g.id === ref))?.accountId ?? ref;
        await (approve ? backend.approveInvite(ref, userId) : backend.declineInvite(ref, userId));
      } else if (isPrompt(note)) await backend.answerPrompt(note.deviceId!, note.ref, approve);
      else if (note.kind === "approval") await (approve ? backend.approveSession(note.ref) : backend.disconnect(note.ref));
      markRead([note.id]);
    } catch (e) {
      failed(approve ? "Couldn't approve" : isPrompt(note) ? "Couldn't deny" : "Couldn't decline", e);
    } finally {
      setActing(undefined);
    }
  };

  return (
    <Popover open={open} onOpenChange={openChange}>
      <Popover.Trigger render={unread
        ? <Button variant="ghost" icon={<BellIcon />} aria-label={`Notifications, ${unread} unread`}><Badge variant="primary">{unread > 99 ? "99+" : unread}</Badge></Button>
        : <Button variant="ghost" shape="square" icon={<BellIcon />} aria-label="Notifications" />} />
      <Popover.Content side="bottom" align="end" className="w-[24rem] max-w-[calc(100vw-1.5rem)] p-0">
        <div ref={panel} className="flex max-h-[min(34rem,calc(100dvh-5rem))] flex-col">
          <div className="flex items-center gap-1 border-b border-kumo-line py-2 pr-2 pl-4">
            <Popover.Title className="mr-auto text-lg font-semibold">Notifications</Popover.Title>
            {deletable.length > 0 && <Button size="sm" variant="ghost" onClick={clear}>Clear all</Button>}
            <Button data-close size="sm" variant="ghost" shape="square" aria-label="Close notifications" title="Close" icon={<XIcon />} onClick={() => openChange(false)} />
          </div>
          {items.length === 0 ? (
            <Empty size="sm" icon={<BellIcon size={32} className="text-kumo-inactive" />} title="No notifications" description="People asking for access, devices that go offline and security messages show up here." className="py-10" />
          ) : (
            <ul className="min-h-0 flex-1 divide-y divide-kumo-hairline overflow-y-auto overscroll-contain" aria-label="Notifications">
              {items.map(note => {
                const label = labelOf(note);
                const NoteIcon = iconOf(note);
                const isNew = fresh.has(note.id) || !note.read;
                return (
                  <li key={note.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 py-3 pr-2 pl-4">
                    <span aria-hidden className="relative flex h-lh items-center text-base text-kumo-subtle">
                      <NoteIcon size={16} />
                      {isNew && <span data-unread="" className="absolute -left-2.5 size-1.5 rounded-full bg-kumo-brand" />}
                    </span>
                    <div className="grid min-w-0 justify-items-start gap-0.5">
                      <span className="min-w-0">
                        {isNew && <span className="sr-only">New. </span>}
                        <Title note={note} strong={isNew} onOpen={() => openChange(false)} />
                      </span>
                      {note.body && <span className="text-base text-kumo-subtle [overflow-wrap:anywhere]">{note.body}</span>}
                      {open && isPrompt(note) && needsAnswer(note) && note.ref && <PromptPicture deviceId={note.deviceId!} id={note.ref} />}
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-kumo-subtle">
                        <LocalTimestamp timestamp={note.createdAt} />
                        {label && <Badge variant={label[1]}>{label[0]}</Badge>}
                        {note.by && note.state !== "pending" && <span className="[overflow-wrap:anywhere]">by {note.by}</span>}
                      </span>
                      {needsAnswer(note) && note.ref && (
                        <span className="flex flex-wrap gap-2 pt-1.5">
                          <Button size="sm" variant="primary" loading={acting === note.id} onClick={() => act(note, true)}>Approve</Button>
                          <Button size="sm" variant="secondary" disabled={acting === note.id} onClick={() => act(note, false)}>{isAccount(note) ? "Decline" : "Deny"}</Button>
                        </span>
                      )}
                    </div>
                    {needsAnswer(note) ? <span /> : (
                      <Button data-delete size="sm" variant="ghost" shape="square" aria-label={`Delete notification: ${note.title}`} title="Delete" icon={<XIcon />} onClick={() => remove(note)} />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Popover.Content>
    </Popover>
  );
}
