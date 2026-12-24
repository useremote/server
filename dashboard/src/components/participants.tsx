import { useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { UsersIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import { toasts } from "../lib/store";
import type { ViewerStats } from "../lib/stream";

/**
 * Who is in this session: the person in control and those watching. The person in control chooses whether more
 * viewers may join; the server applies it by rank (a User keeps out Users, an Admin Users and Admins, the Owner everyone).
 */
export function Participants({ stats }: { stats?: ViewerStats }) {
  const [busy, setBusy] = useState(false);
  const people = stats?.participants ?? [];
  if (people.length < 2 && !stats?.shared) return null;
  const me = people.find(p => p.you);
  const controller = people.find(p => p.seat === "control");
  const choose = async (allow: boolean) => {
    if (!stats?.sessionId || busy) return;
    setBusy(true);
    try {
      await call("POST", "/api/sessions/" + encodeURIComponent(stats.sessionId) + "/viewers", { allow });
    } catch (e) {
      toasts.add({ title: "Couldn't change who may watch", description: e instanceof Error ? e.message : undefined, timeout: 5000 });
    } finally {
      setBusy(false);
    }
  };
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="ghost" icon={<UsersIcon />} aria-label={`${people.length} in this session`}>{people.length}</Button>} />
      <DropdownMenu.Content align="end" className="w-64">
        <DropdownMenu.Group>
          <DropdownMenu.Label>{stats?.shared ? `Watching${controller ? ` ${controller.name}'s session` : ""}` : "In this session"}</DropdownMenu.Label>
          {people.map(p => (
            <DropdownMenu.Item key={p.id} disabled>
              <span className="flex w-full items-center justify-between gap-2">
                <span className="min-w-0 truncate">{p.name}{p.you ? " (you)" : ""}</span>
                <Badge variant={p.seat === "control" ? "primary" : "secondary"}>{p.seat === "control" ? "In control" : "Watching"}</Badge>
              </span>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Group>
        {me?.seat === "control" && (
          <DropdownMenu.Item selected={!stats?.restricted} disabled={busy} onClick={() => choose(!!stats?.restricted)}>
            Allow more viewers
          </DropdownMenu.Item>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
