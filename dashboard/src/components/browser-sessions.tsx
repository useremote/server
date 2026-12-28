import { useEffect, useState } from "react";
import { SignOutIcon } from "@phosphor-icons/react";
import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { call, withStepUp } from "../lib/remote-backend";
import { ConfirmationCancelled } from "../lib/backend";
import { Card, ConfirmDialog, DismissibleBanner, LocalTimestamp, Row, RowAction } from "./common";
import { formatDateTime } from "../lib/clock";
import { toasts } from "../lib/store";

type Browser = { id: string; current: boolean; client: string; created: string };

export function BrowserSessions() {
  const [rows, setRows] = useState<Browser[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [ending, setEnding] = useState<Browser>();
  const [endOpen, setEndOpen] = useState(false);
  async function refresh(revoke?: string) {
    setBusy(true);
    setProblem("");
    try {
      if (revoke) {
        await withStepUp(() => call("DELETE", "/api/browsers/" + revoke));
        setRows(old => old.filter(row => row.id !== revoke));
        toasts.add({ title: "Browser signed out", timeout: 5000 });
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
      <Text as="h2" variant="heading">Your signed-in browsers</Text>
      <DismissibleBanner show={!!problem} variant="error" size="sm" title="Couldn't update your browsers" description={problem}
        action={<Button size="sm" disabled={busy} onClick={() => void refresh()}>Try again</Button>} />
      {rows.length > 0 && <Card>
        {rows.map(row => <Row key={row.id} className="flex-wrap justify-between gap-3">
          <div className="grid gap-0.5 text-base">
            <span className="font-medium">{row.client}{row.current && " (this browser)"}</span>
            <span className="text-kumo-subtle">Signed in <LocalTimestamp timestamp={row.created} inline /></span>
          </div>
          {!row.current && <RowAction disabled={busy} tip="Sign out" icon={<SignOutIcon className="text-kumo-danger" />}
            label={"Sign out " + row.client + " signed in " + formatDateTime(row.created)}
            onClick={() => { setEnding(row); setEndOpen(true); }} />}
        </Row>)}
      </Card>}
      <ConfirmDialog open={endOpen} onOpenChange={setEndOpen} title={`Sign out ${ending?.client ?? "this browser"}?`}
        description="This ends all sessions in that browser. It will need to sign in again." confirm="Sign out"
        onConfirm={() => ending && void refresh(ending.id)} />
    </section>
  );
}
