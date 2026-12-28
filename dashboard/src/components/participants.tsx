import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Popover } from "@cloudflare/kumo/components/popover";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { UserMinusIcon, UsersIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import { toasts } from "../lib/store";
import { cx } from "./common";
import type { ViewerStats } from "../lib/stream";

/**
 * Who is in this session: the person in control and those watching. Whoever could end someone's session on the device
 * page can disconnect them here (access.ts mayEnd). The person in control chooses whether more viewers may join; the
 * server applies it by rank (a User keeps out Users, an Admin Users and Admins, the Owner everyone).
 */
export function Participants({ stats }: { stats?: ViewerStats }) {
  // The request that runs: a participant's id, or "viewers".
  const [busy, setBusy] = useState("");
  const people = stats?.participants ?? [];
  if (people.length < 2 && !stats?.shared) return null;
  const me = people.find(p => p.you);
  const removable = people.some(p => p.ends);
  const change = async (what: string, failed: string, request: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(what);
    try {
      await request();
    } catch (e) {
      toasts.add({ title: failed, description: e instanceof Error ? e.message : undefined, timeout: 5000 });
    } finally {
      setBusy("");
    }
  };
  const session = (id: string) => "/api/sessions/" + encodeURIComponent(id);
  return (
    <Popover>
      <Popover.Trigger render={<Button variant="ghost" icon={<UsersIcon />} aria-label={`${people.length} in this session`}>{people.length}</Button>} />
      <Popover.Content side="bottom" align="end" className="w-72 max-w-[calc(100vw-1.5rem)] p-1.5 text-base motion-reduce:transition-none">
        <Popover.Title className="px-2 py-1.5 text-base font-semibold">In this session</Popover.Title>
        <ul className="m-0 max-h-[min(20rem,50dvh)] list-none overflow-y-auto p-0" aria-label="People in this session">
          {people.map(p => (
            <li key={p.id} className={cx("flex h-9 items-center gap-2 pl-2 text-kumo-default", !removable && "pr-2")}>
              <span className="min-w-0 truncate" title={p.name}>{p.name}{p.you ? " (you)" : ""}</span>
              <span className="ml-auto shrink-0 text-kumo-subtle">{p.seat === "control" ? "In control" : "Watching"}</span>
              {/* The column stays when only some can be disconnected, so the words line up. */}
              {removable && <span className="flex w-8 shrink-0 justify-center">
                {p.ends && <Tooltip content="Disconnect" side="left" render={<Button size="sm" variant="ghost" shape="square" className="!text-kumo-danger" aria-label={`Disconnect ${p.name}`}
                  icon={<UserMinusIcon />} loading={busy === p.id} disabled={!!busy}
                  onClick={() => void change(p.id, `Couldn't disconnect ${p.name}`, () => call("DELETE", session(p.id)))} />} />}
              </span>}
            </li>
          ))}
        </ul>
        {me?.seat === "control" && stats?.sessionId && (
          <div className="mt-1.5 flex h-10 items-center justify-between gap-4 border-t border-kumo-hairline px-2 pt-1.5 text-kumo-default">
            Allow more viewers
            <Switch size="sm" aria-label="Allow more viewers" checked={!stats.restricted} disabled={!!busy}
              onCheckedChange={allow => void change("viewers", "Couldn't change who may watch", () => call("POST", session(stats.sessionId!) + "/viewers", { allow }))} />
          </div>
        )}
      </Popover.Content>
    </Popover>
  );
}
