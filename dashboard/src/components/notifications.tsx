import { useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Popover } from "@cloudflare/kumo/components/popover";
import { Text } from "@cloudflare/kumo/components/text";
import { BellIcon } from "@phosphor-icons/react";
import { backend } from "../lib/backend";
import { call } from "../lib/remote-backend";
import { getState, toasts } from "../lib/store";
import { PromptPicture } from "./permission-prompts";

/** apps/dashboard/server/notifications.ts Note, as the page sees it. */
export type Note = {
  id: string; key?: string; kind: "assistance" | "approval" | "device" | "control" | "presence" | "security";
  title: string; body?: string; deviceId?: string; ref?: string;
  state: "info" | "pending" | "completed" | "denied" | "expired"; createdAt: number; read: boolean; by?: string;
};
type Feed = { items: Note[]; unread: number };

const stateLabel: Partial<Record<Note["state"], [string, "success" | "error" | "neutral" | "warning"]>> = {
  pending: ["Waiting", "warning"], completed: ["Done", "success"], denied: ["Denied", "error"], expired: ["Expired", "neutral"],
};
/** A Windows permission prompt on a device this person owns. */
const isPrompt = (note: Note) => !!note.key?.startsWith("uac:") && !!note.deviceId;
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The header bell: what needs this person's attention, kept by the server and pushed as it changes. */
export function NotificationBell() {
  const [feed, setFeed] = useState<Feed>({ items: [], unread: 0 });
  const [open, setOpen] = useState(false);
  const [acting, setActing] = useState<string>();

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

  const markRead = (ids: string[]) => {
    if (!ids.length) return;
    call<Feed>("POST", "/api/notifications/read", { ids }).then(setFeed, () => {});
  };
  const openChange = (next: boolean) => {
    setOpen(next);
    // Opening the list reads what it shows, except requests still waiting for an answer.
    if (next) markRead(feed.items.filter(n => !n.read && n.state !== "pending").map(n => n.id));
  };
  const act = async (note: Note, approve: boolean) => {
    if (!note.ref || acting) return;
    setActing(note.id);
    try {
      if (note.key?.startsWith("account:")) {
        // The same request the Users page lists: a whole account, or one grant of it.
        const ref = note.ref;
        const userId = getState().users.find(u => u.grants?.some(g => g.id === ref))?.accountId ?? ref;
        await (approve ? backend.approveInvite(ref, userId) : backend.declineInvite(ref, userId));
      } else if (isPrompt(note)) await backend.answerPrompt(note.deviceId!, note.ref, approve);
      else if (note.kind === "approval") await (approve ? backend.approveSession(note.ref) : backend.disconnect(note.ref));
      markRead([note.id]);
    } catch (e) {
      toasts.add({ title: approve ? "Couldn't approve" : isPrompt(note) ? "Couldn't deny" : "Couldn't decline", description: e instanceof Error ? e.message : undefined, timeout: 5000 });
    } finally {
      setActing(undefined);
    }
  };

  const unread = feed.unread;
  return (
    <Popover open={open} onOpenChange={openChange}>
      <Popover.Trigger render={unread
        ? <Button variant="ghost" icon={<BellIcon />} aria-label={`Notifications, ${unread} unread`}><Badge variant="primary">{unread > 99 ? "99+" : unread}</Badge></Button>
        : <Button variant="ghost" shape="square" icon={<BellIcon />} aria-label="Notifications" />} />
      <Popover.Content aria-label="Notifications" side="bottom" align="end" className="flex max-h-[min(32rem,calc(100dvh-5rem))] w-[22rem] max-w-[calc(100vw-2rem)] flex-col p-0">
        <div className="flex items-center justify-between border-b border-kumo-line px-4 py-3">
          <Text bold>Notifications</Text>
          {feed.items.some(n => !n.read) && (
            <Button size="sm" variant="ghost" onClick={() => call<Feed>("POST", "/api/notifications/read", { all: true }).then(setFeed, () => {})}>Mark all read</Button>
          )}
        </div>
        {feed.items.length === 0 ? (
          <Empty size="sm" icon={<BellIcon size={32} className="text-kumo-inactive" />} title="Nothing new" description="Requests, devices coming online and security events show up here." className="py-10" />
        ) : (
          <ul className="flex flex-col overflow-y-auto" aria-label="Notifications">
            {feed.items.map(note => {
              const label = stateLabel[note.state];
              return (
                <li key={note.id} className="flex flex-col gap-1 border-b border-kumo-line px-4 py-3 last:border-b-0">
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0">
                      {!note.read && <span className="sr-only">Unread. </span>}
                      <Text bold={!note.read}>{note.title}</Text>
                    </span>
                    <span className="shrink-0 text-xs text-kumo-subtle">{time(note.createdAt)}</span>
                  </span>
                  {note.body && <Text variant="secondary" size="sm">{note.body}</Text>}
                  {open && isPrompt(note) && note.state === "pending" && note.kind === "approval" && note.ref && <PromptPicture deviceId={note.deviceId!} id={note.ref} />}
                  {(label || note.by) && (
                    <span className="flex items-center gap-2">
                      {label && <Badge variant={label[1]}>{label[0]}</Badge>}
                      {note.by && note.state !== "pending" && <Text variant="secondary" size="sm">by {note.by}</Text>}
                    </span>
                  )}
                  {note.state === "pending" && note.kind === "approval" && note.ref && (
                    <span className="flex gap-2 pt-1">
                      <Button size="sm" variant="primary" loading={acting === note.id} onClick={() => act(note, true)}>Approve</Button>
                      <Button size="sm" variant="secondary" disabled={acting === note.id} onClick={() => act(note, false)}>{note.key?.startsWith("account:") ? "Decline" : "Deny"}</Button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Popover.Content>
    </Popover>
  );
}
