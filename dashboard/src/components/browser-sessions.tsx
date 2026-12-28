import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { call, withStepUp } from "../lib/remote-backend";
import { ConfirmationCancelled } from "../lib/backend";
import { Card, ConfirmDialog, DismissibleBanner, LocalTimestamp, Row } from "./common";
import { formatDateTime } from "../lib/clock";

type Browser = { id: string; current: boolean; client: string; created: string; expires: string };

export function BrowserSessions() {
  const [rows, setRows] = useState<Browser[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");
  const [ending, setEnding] = useState<Browser>();
  const [endOpen, setEndOpen] = useState(false);
  async function refresh(revoke?: string) {
    setBusy(true);
    setMessage("");
    setProblem("");
    try {
      if (revoke) {
        await withStepUp(() => call("DELETE", "/api/browsers/" + revoke), "Signing out another browser needs a recent sign-in.");
        setRows(old => old.filter(row => row.id !== revoke));
        setMessage("Browser signed out.");
      }
      setRows(await call<Browser[]>("GET", "/api/browsers"));
    } catch (e) {
      if (!(e instanceof ConfirmationCancelled)) setProblem(e instanceof Error ? e.message : "Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void refresh(); }, []);
  return (
    <section className="grid gap-3">
      <div className="flex items-center justify-between gap-3">
        <Text as="h2" variant="heading">Your signed-in browsers</Text>
        <Button disabled={busy} aria-label="Refresh browsers" onClick={() => void refresh()}>Refresh</Button>
      </div>
      <div role="status" className="text-base empty:hidden">{message}</div>
      <DismissibleBanner show={!!problem} variant="error" size="sm" title="Couldn't update your browsers" description={problem} />
      {rows.length > 0 && <Card>
        {rows.map(row => <Row key={row.id} className="flex-wrap justify-between gap-3">
          <div className="grid gap-1 text-base">
            <span className="font-medium">{row.client}{row.current && " (this browser)"}</span>
            <span className="text-kumo-subtle">Signed in <LocalTimestamp timestamp={row.created} inline /></span>
            <span className="text-kumo-subtle">Stays signed in until {formatDateTime(row.expires)}</span>
          </div>
          {!row.current && <Button variant="secondary-destructive" disabled={busy}
            aria-label={"Sign out " + row.client + " signed in " + formatDateTime(row.created)}
            onClick={() => { setEnding(row); setEndOpen(true); }}>Sign out</Button>}
        </Row>)}
      </Card>}
      <ConfirmDialog open={endOpen} onOpenChange={setEndOpen} title={`Sign out ${ending?.client ?? "this browser"}?`}
        description="That browser has to sign in again to use Remote. Anything it has open ends." confirm="Sign out"
        onConfirm={() => ending && void refresh(ending.id)} />
    </section>
  );
}
