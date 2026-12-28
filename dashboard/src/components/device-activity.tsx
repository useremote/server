// What is happening on a device right now, shown on its row and its page: who is connected or asking to, and open
// terminals. Ending or approving one happens here; past connections are in History.
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { call } from "../lib/remote-backend";
import { actions, isMine, openDialog, toasts, useStore } from "../lib/store";
import type { Device, Session } from "../lib/types";

export type Terminal = { id: string; deviceId: string; device: string; user: string; since: string };

/** Open terminals, asked for only by people who may have one to see. */
export function useTerminals(wanted: boolean) {
  const [rows, setRows] = useState<Terminal[]>([]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const load = () => call<Terminal[]>("GET", "/api/terminals").then(r => live && setRows(r), () => {});
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [wanted]);
  const end = async (t: Terminal) => {
    try {
      await call("DELETE", `/api/terminals/${t.id}`);
      setRows(old => old.filter(r => r.id !== t.id));
      toasts.add({ title: `Terminal on ${t.device} ended`, timeout: 5000 });
    } catch (e) {
      toasts.add({ title: "Couldn't end the terminal", description: e instanceof Error ? e.message : undefined, variant: "error", timeout: 0 });
    }
  };
  return { rows, end };
}

function Line({ tone, children }: { tone: "success" | "warning"; children: string }) {
  return (
    <span className="flex min-w-0 items-start gap-2 text-base text-kumo-default">
      <span aria-hidden className="flex h-lh shrink-0 items-center"><span className={`size-1.5 rounded-full ${tone === "warning" ? "bg-kumo-warning" : "bg-kumo-success"}`} /></span>
      {children}
    </span>
  );
}

function describe(s: Session, mine: boolean) {
  const who = mine ? "You" : s.user;
  const are = mine ? "are" : "is";
  if (s.pending) return s.waitingForComputer ? `${who} ${are} waiting for someone at the device` : `${who} ${mine ? "want" : "wants"} to connect`;
  if (s.held) return `${who} stepped away`;
  return s.seat === "view" || s.access === "view" ? `${who} ${are} watching` : `${who} ${are} in control`;
}

export function DeviceActivity({ device, terminals }: { device: Pick<Device, "id" | "name" | "manages">; terminals?: ReturnType<typeof useTerminals> }) {
  const sessions = useStore(s => s.sessions);
  const [approving, setApproving] = useState<string | null>(null);
  const here = sessions.filter(s => s.deviceId === device.id);
  const shells = terminals?.rows.filter(t => t.deviceId === device.id) ?? [];
  if (!here.length && !shells.length) return null;
  return (
    <ul className="grid gap-1.5">
      {here.map(s => {
        const mine = isMine(s);
        const text = describe(s, mine);
        const mayEnd = s.canDisconnect ?? (!!device.manages || (mine && !s.pending));
        return (
          <li key={s.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Line tone={s.pending ? "warning" : "success"}>{text}</Line>
            {s.pending ? !s.waitingForComputer && device.manages && s.canDisconnect !== false && (
              <span className="flex gap-2">
                <Button size="sm" variant="primary" loading={approving === s.id} disabled={approving !== null}
                  onClick={async () => { setApproving(s.id); await actions.approveSession(s.id); setApproving(null); }}>Approve</Button>
                <Button size="sm" variant="secondary-destructive" disabled={approving === s.id} onClick={() => openDialog("disconnect", { sessionId: s.id })}>Decline</Button>
              </span>
            ) : mayEnd && (
              <Button size="sm" variant="secondary-destructive" aria-label={`End ${mine ? "your" : `${s.user}'s`} session on ${device.name}`}
                onClick={() => openDialog("disconnect", { sessionId: s.id })}>End</Button>
            )}
          </li>
        );
      })}
      {shells.map(t => (
        <li key={t.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Line tone="success">{`${t.user} has a terminal open`}</Line>
          <Button size="sm" variant="secondary-destructive" aria-label={`End the terminal on ${device.name}`} onClick={() => void terminals!.end(t)}>End</Button>
        </li>
      ))}
    </ul>
  );
}
