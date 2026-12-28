// Settings > Server > Diagnostics: the owner runs Remote Server's checks from the dashboard (GET /api/diagnostics) and
// applies the fixes that are safe from here (POST /api/diagnostics/fix, after "Confirm it's you"). Everything else says
// what to do, and where: most repairs need the Remote Server app on the server computer. See docs/troubleshooting.md.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { CheckCircleIcon, MinusCircleIcon, WarningCircleIcon, XCircleIcon } from "@phosphor-icons/react";
import { call, withStepUp } from "../lib/remote-backend";
import { navigate } from "../lib/router";
import { failed, toasts, useStore } from "../lib/store";
import { isOwnerAccount } from "../lib/owner";
import { dashboardReport } from "../lib/report";
import { formatTime } from "../lib/clock";
import { Card, ConfirmDialog, copyText, DialogClose, DialogHeader, DismissibleBanner, PageHeader, Row, cx } from "../components/common";
import { AppShell } from "../components/shell";

type Status = "pass" | "warn" | "fail" | "skip";
type Fix = { id: string; label: string; needsConfirmation: boolean; needsAdmin: boolean };
/** `log` is what the test did, line by line and without names and addresses. A line that starts with two spaces answers the one above. */
export type Check = { id: string; title: string; status: Status; detail: string; log?: string[]; fix?: Fix };
type Report = { generatedAt: string; checks: Check[] };

/** The fixes the server runs for the dashboard (SAFE_FIXES in server/diagnostics.ts), and what each one does. */
const safeFixes: Record<string, { title: string; button: string; done: string; effect: string }> = {
  "reissue-certificate": {
    title: "Renew the HTTPS certificate",
    button: "Renew",
    done: "Certificate renewed",
    effect: "Makes a new certificate with the same key and uses it at once. Paired devices keep working. Browsers may show the certificate warning once more.",
  },
};

/** What to do about a problem the dashboard can't fix, in plain words. */
const guidance: Record<string, string> = {
  settings: "Open the Remote Server app on the server computer and reset the settings there.",
  port: "Open the Remote Server app on the server computer. It shows which program uses the port and can restart the server.",
  origin: "Open the Remote Server app on the server computer and choose Use new address, then restart the server.",
  firewall: "Open the Remote Server app on the server computer and choose Allow. Windows asks for administrator approval.",
  "public-url": "", // its detail says where already
  disk: "Free up space on the server computer's drive, then run the tests again.",
  "data-folder": "Make sure the account that runs Remote Server can write to its data folder.",
  "auth-file": "Restore a recent backup from the Remote Server app on the server computer.",
  database: "Restore a recent backup from the Remote Server app on the server computer.",
  owner: "Restore a recent backup from the Remote Server app on the server computer.",
};
const fallbackGuidance = "Open the Remote Server app on the server computer for more help.";

/** The groups and icons of Remote Server's and Remote Connect's own Diagnostics (crates/remote-ui, `tests`). */
const groups: { title: string; statuses: Status[] }[] = [
  { title: "Needs attention", statuses: ["fail", "warn"] },
  { title: "Passed", statuses: ["pass"] },
  { title: "Not tested", statuses: ["skip"] },
];
const groupOf = (status: Status) => groups.find((g) => g.statuses.includes(status))!.title;
const statusIcon: Record<Status, ReactNode> = {
  fail: <XCircleIcon className="text-kumo-danger" />,
  warn: <WarningCircleIcon className="text-kumo-warning" />,
  pass: <CheckCircleIcon className="text-kumo-success" />,
  skip: <MinusCircleIcon className="text-kumo-subtle" />,
};
const statusColor: Record<Status, string> = { fail: "text-kumo-danger", warn: "text-kumo-warning", pass: "text-kumo-success", skip: "text-kumo-subtle" };

const inOrder = (checks: Check[]) => groups.map((g) => ({ ...g, checks: g.statuses.flatMap((s) => checks.filter((c) => c.status === s)) })).filter((g) => g.checks.length);
const fixable = (c: Check) => c.status !== "pass" && !!c.fix && c.fix.id in safeFixes;

/** The detail strings end without a full stop. */
const sentence = (text: string) => (text && !/[.!?]$/.test(text) ? text + "." : text);

function CheckRow({ check, busy, onFix }: { check: Check; busy: boolean; onFix: (id: string) => void }) {
  const problem = check.status === "warn" || check.status === "fail";
  // One that passed has nothing to add to its name.
  const says = check.status === "pass" ? "" : [sentence(check.detail), problem && !fixable(check) && (guidance[check.id] ?? fallbackGuidance)].filter(Boolean).join(" ");
  return (
    <Row className="flex-wrap gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-1 basis-60 items-start gap-2 text-base text-kumo-default">
        <span aria-hidden className="flex h-lh shrink-0 items-center [&>svg]:size-4">{statusIcon[check.status]}</span>
        <div className="grid min-w-0 [overflow-wrap:anywhere]">
          <span>{check.title}</span>
          {says && <span className="text-kumo-subtle">{says}</span>}
        </div>
      </div>
      {fixable(check) && <Button size="sm" loading={busy} onClick={() => onFix(check.fix!.id)}>{safeFixes[check.fix!.id]!.button}</Button>}
    </Row>
  );
}

function Results({ checks, busy, onFix }: { checks: Check[]; busy: boolean; onFix: (id: string) => void }) {
  return (
    <Card className="overflow-hidden">
      {inOrder(checks).map((g) => (
        <section key={g.title} aria-label={g.title} className="border-t border-kumo-hairline first:border-t-0">
          <h2 className="m-0 flex min-h-8 items-center border-b border-kumo-hairline bg-kumo-recessed px-4 py-1.5 text-base font-medium text-kumo-subtle">{g.title}</h2>
          <div>{g.checks.map((c) => <CheckRow key={c.id} check={c} busy={busy} onFix={onFix} />)}</div>
        </section>
      ))}
    </Card>
  );
}

const hasLog = (report: Report | null) => !!report?.checks.some((c) => c.log?.length);

/** What the tests really did, one after another. It copies exactly what it shows. */
function TestLog({ report, open, onOpenChange }: { report: Report; open: boolean; onOpenChange: (open: boolean) => void }) {
  const version = useStore((s) => s.releases?.current);
  const tests = inOrder(report.checks).flatMap((g) => g.checks);
  const time = formatTime(report.generatedAt);
  const copy = async () => {
    const text = [`Remote Server${version ? ` ${version}` : ""}, tests at ${time}`,
      ...tests.map((c) => [`${c.title}: ${groupOf(c.status)}`, ...(c.log ?? []).map((l) => "  " + l)].join("\n"))].join("\n\n") + "\n";
    if (await copyText(text)) {
      toasts.add({ title: "Log copied", timeout: 5000 });
      onOpenChange(false);
    } else toasts.add({ title: "Couldn't copy the log", description: "Select the text and copy it manually.", variant: "error", timeout: 6000 });
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog size="xl" className="grid max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] gap-6 p-5 sm:p-8">
        <DialogHeader title="Test log" description={`Run at ${time}. Names, addresses and secrets are replaced.`} />
        <div tabIndex={0} role="region" aria-label="Test log" className="max-h-[min(60vh,480px)] overflow-y-auto rounded-lg bg-kumo-recessed px-4 py-3 text-sm text-kumo-default ring ring-kumo-line [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none">
          {tests.map((c) => (
            <section key={c.id} className="mt-3 first:mt-0">
              <h3 className="m-0 text-sm font-semibold">{c.title} <span className={cx("font-normal", statusColor[c.status])}>{groupOf(c.status)}</span></h3>
              {(c.log ?? []).map((line, i) => line.startsWith("  ")
                ? <div key={i} className="terminal-font pl-[4ch] whitespace-pre-wrap text-kumo-subtle">{line.slice(2)}</div>
                : <div key={i} className="terminal-font pl-[2ch] whitespace-pre-wrap">{line}</div>)}
            </section>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Close</Button>
          <Button variant="primary" onClick={() => void copy()}>Copy</Button>
        </div>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}

export function DiagnosticsPage() {
  const owner = useStore((s) => isOwnerAccount(s.me));
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  // The fix being confirmed. Kept after closing so the dialog keeps its words while it animates out.
  const [confirming, setConfirming] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);

  const runTests = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setReport(await call<Report>("GET", "/api/diagnostics"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The server didn't answer.");
    } finally {
      setLoading(false);
    }
  }, []);
  // Opening the page is asking for the results, so the first run starts on its own.
  useEffect(() => { if (owner) void runTests(); }, [owner, runTests]);

  const copyReport = async () => {
    const text = dashboardReport(report!.checks, report!.generatedAt);
    if (await copyText(text)) {
      toasts.add({ title: "Report copied", description: "The report excludes names and addresses.", timeout: 6000 });
    } else {
      // No clipboard here: the same text as a file.
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
      link.download = "remote-report.md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 0);
    }
  };

  const applyFix = async (id: string) => {
    setBusy(true);
    try {
      const result = await withStepUp(() => call<{ message: string; checks: Check[] }>("POST", "/api/diagnostics/fix", { id }));
      setReport({ generatedAt: new Date().toISOString(), checks: result.checks });
      toasts.add({ title: safeFixes[id]!.done, description: result.message, timeout: 6000 });
    } catch (e) {
      failed("Couldn't fix it", e);
    } finally {
      setBusy(false);
    }
  };

  const crumbs = [{ label: "Settings", href: "/settings/server" }, { label: "Diagnostics" }];
  if (!owner) {
    return (
      <AppShell crumbs={crumbs}>
        <Empty title="Only the owner can run diagnostics"
          contents={<Button onClick={() => navigate("/settings/server")}>Back to settings</Button>} />
      </AppShell>
    );
  }
  return (
    <AppShell crumbs={crumbs}>
      <PageHeader
        title="Diagnostics"
        actions={<>
          {hasLog(report) && <Button onClick={() => setLogOpen(true)}>View log</Button>}
          {report && <Button onClick={() => void copyReport()}>Copy report</Button>}
          <Tooltip disabled={!report} content={report ? `Last run at ${formatTime(report.generatedAt)}` : ""}
            render={<Button variant="primary" loading={loading} disabled={busy} onClick={() => void runTests()}>Run tests</Button>} />
        </>}
      />
      <DismissibleBanner show={!!error} variant="error" title="Couldn't run the tests" description={sentence(error)}
        action={<Button size="sm" onClick={() => void runTests()}>Try again</Button>} />
      {!report && loading && (
        <div className="flex items-center justify-center gap-3 px-5 py-12">
          <Loader size="sm" aria-hidden />
          <span role="status" className="text-base text-kumo-subtle">Running tests…</span>
        </div>
      )}
      {report && <Results checks={report.checks} busy={busy} onFix={(id) => { setConfirming(id); setConfirmOpen(true); }} />}
      {report && <TestLog report={report} open={logOpen} onOpenChange={setLogOpen} />}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`${safeFixes[confirming]?.title ?? "Fix this"}?`}
        description={safeFixes[confirming]?.effect}
        confirm={safeFixes[confirming]?.button ?? "Fix"}
        tone="primary"
        onConfirm={() => void applyFix(confirming)}
      />
    </AppShell>
  );
}
