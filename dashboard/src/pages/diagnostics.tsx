// Settings > Server > Diagnostics: the owner runs Remote Server's checks from the dashboard (GET /api/diagnostics) and
// applies the fixes that are safe from here (POST /api/diagnostics/fix, after "Confirm it's you"). Everything else says
// what to do, and where: most repairs need the Remote Server app on the server computer. See docs/troubleshooting.md.
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Meter } from "@cloudflare/kumo/components/meter";
import { Text } from "@cloudflare/kumo/components/text";
import { ArrowClockwiseIcon, CopyIcon, ShieldCheckIcon, WrenchIcon } from "@phosphor-icons/react";
import { call, withStepUp } from "../lib/remote-backend";
import { navigate } from "../lib/router";
import { toasts, useStore } from "../lib/store";
import { isOwnerAccount } from "../lib/owner";
import { formatDateTime } from "../lib/clock";
import { dashboardReport } from "../lib/report";
import { Card, ConfirmDialog, PageHeader, Row } from "../components/common";
import { AppShell } from "../components/shell";

type Status = "pass" | "warn" | "fail" | "skip";
type Area = "server" | "network" | "data" | "security";
type Fix = { id: string; label: string; needsConfirmation: boolean; needsAdmin: boolean };
export type Check = { id: string; area: Area; title: string; status: Status; detail: string; fix?: Fix };
type Report = { generatedAt: string; checks: Check[] };

/** The fixes the server runs for the dashboard (SAFE_FIXES in server/diagnostics.ts), and what each one does. */
const safeFixes: Record<string, { label: string; effect: string }> = {
  "reissue-certificate": {
    label: "Renew the HTTPS certificate",
    effect: "Makes a new certificate with the same key and uses it at once. Paired devices keep working. Browsers may show the certificate warning once more.",
  },
  "create-backup": {
    label: "Back up now",
    effect: "Saves accounts, settings, history and the certificate to the backups folder on the server computer.",
  },
};

/** What to do about a problem the dashboard can't fix, in plain words. */
const guidance: Record<string, string> = {
  settings: "Open the Remote Server app on the server computer and reset the settings there.",
  port: "Open the Remote Server app on the server computer. It shows which program uses the port and can restart the server.",
  origin: "Open the Remote Server app on the server computer and choose Use new address, then restart the server.",
  firewall: "Open the Remote Server app on the server computer and choose Allow. Windows asks for administrator approval.",
  "public-url": "Check that your reverse proxy or tunnel points at this server, then run the tests again.",
  disk: "Free up space on the server computer's drive, then run the tests again.",
  "data-folder": "Make sure the account that runs Remote Server can write to its data folder.",
  "auth-file": "Restore a recent backup from the Remote Server app on the server computer.",
  database: "Restore a recent backup from the Remote Server app on the server computer.",
  owner: "Restore a recent backup from the Remote Server app on the server computer.",
};
const fallbackGuidance = "Open the Remote Server app on the server computer for more help.";

const areas: { id: Area; title: string }[] = [
  { id: "server", title: "Server" },
  { id: "network", title: "Network" },
  { id: "data", title: "Data" },
  { id: "security", title: "Security" },
];

const statusBadge: Record<Status, { label: string; variant: "success" | "warning" | "error" | "neutral" }> = {
  pass: { label: "Passed", variant: "success" },
  warn: { label: "Warning", variant: "warning" },
  fail: { label: "Problem", variant: "error" },
  skip: { label: "Not checked", variant: "neutral" },
};

const fixable = (c: Check) => c.status !== "pass" && !!c.fix && c.fix.id in safeFixes;

/** The detail strings end without a full stop. */
const sentence = (text: string) => (text && !/[.!?]$/.test(text) ? text + "." : text);

function CheckRow({ check, busy, onFix }: { check: Check; busy: string; onFix: (ids: string[]) => void }) {
  const badge = statusBadge[check.status];
  const needsHelp = check.status === "warn" || check.status === "fail";
  return (
    <Row className="flex-wrap items-start gap-x-4 gap-y-2 py-3">
      <div className="grid min-w-0 flex-1 basis-60 gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-base text-kumo-default">{check.title}</span>
          <Badge variant={badge.variant} appearance="dot">{badge.label}</Badge>
        </span>
        {check.detail && <span className="text-base text-kumo-subtle">{sentence(check.detail)}</span>}
        {needsHelp && !fixable(check) && <span className="text-sm text-kumo-default">{guidance[check.id] ?? fallbackGuidance}</span>}
      </div>
      {fixable(check) && (
        <Button size="sm" icon={<WrenchIcon />} loading={busy === check.fix!.id} disabled={!!busy} onClick={() => onFix([check.fix!.id])}>
          {safeFixes[check.fix!.id]!.label}
        </Button>
      )}
    </Row>
  );
}

function Results({ report, busy, onFix }: { report: Report; busy: string; onFix: (ids: string[]) => void }) {
  const counted = report.checks.filter((c) => c.status !== "skip");
  const passed = counted.filter((c) => c.status === "pass").length;
  const problems = report.checks.filter((c) => c.status === "fail").length;
  const warnings = report.checks.filter((c) => c.status === "warn").length;
  const fixes = [...new Set(report.checks.filter(fixable).map((c) => c.fix!.id))];
  const summary = problems + warnings === 0 ? "Everything checked is working."
    : [problems && `${problems} ${problems === 1 ? "problem" : "problems"}`, warnings && `${warnings} ${warnings === 1 ? "warning" : "warnings"}`].filter(Boolean).join(" and ") + " found.";
  return (
    <>
      <Card className="grid gap-4 px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1" role="status">
            <Text as="h2" variant="heading">{summary}</Text>
            <Text variant="secondary">Tested {formatDateTime(report.generatedAt)}</Text>
          </div>
          {fixes.length > 0 && (
            <Button icon={<WrenchIcon />} disabled={!!busy} loading={busy === "all"} onClick={() => onFix(fixes)}>
              Fix issues
            </Button>
          )}
        </div>
        <Meter label="Checks passed" value={counted.length ? (passed / counted.length) * 100 : 0} customValue={`${passed} of ${counted.length}`} />
      </Card>
      {areas.map((area) => {
        const checks = report.checks.filter((c) => c.area === area.id);
        if (!checks.length) return null;
        return (
          <section key={area.id} aria-labelledby={`diagnostics-${area.id}`} className="grid gap-3">
            <Text as="h2" variant="heading" id={`diagnostics-${area.id}`}>{area.title}</Text>
            <Card>
              {checks.map((c) => <CheckRow key={c.id} check={c} busy={busy} onFix={onFix} />)}
            </Card>
          </section>
        );
      })}
    </>
  );
}

export function DiagnosticsPage() {
  const owner = useStore((s) => isOwnerAccount(s.me));
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  // The fixes being confirmed. Kept after closing so the dialog keeps its words while it animates out.
  const [confirming, setConfirming] = useState<string[]>([]);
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
    try {
      await navigator.clipboard.writeText(text);
      toasts.add({ title: "Report copied", description: "Paste it to whoever is helping you. Names and addresses are left out.", timeout: 6000 });
    } catch {
      // No clipboard here: the same text as a file.
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
      link.download = "remote-report.md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 0);
    }
  };

  const applyFixes = async (ids: string[]) => {
    setBusy(ids.length > 1 ? "all" : ids[0]!);
    try {
      for (const id of ids) {
        const result = await withStepUp(() => call<{ message: string; checks: Check[] }>("POST", "/api/diagnostics/fix", { id }),
          "Repairing the server needs a recent sign-in.");
        setReport({ generatedAt: new Date().toISOString(), checks: result.checks });
        toasts.add({ title: safeFixes[id]?.label ?? "Fixed", description: result.message, timeout: 6000 });
      }
    } catch (e) {
      toasts.add({ title: "Couldn't fix it", description: e instanceof Error ? e.message : undefined, variant: "error", timeout: 8000 });
    } finally {
      setBusy("");
    }
  };

  const crumbs = [{ label: "Settings", href: "/settings/server" }, { label: "Diagnostics" }];
  if (!owner) {
    return (
      <AppShell crumbs={crumbs}>
        <Empty title="Only the owner can run diagnostics" description="Ask the owner of this server to run them."
          contents={<Button onClick={() => navigate("/settings/server")}>Back to settings</Button>} />
      </AppShell>
    );
  }
  return (
    <AppShell crumbs={crumbs}>
      <PageHeader
        title="Diagnostics"
        description="Checks that Remote Server is set up correctly and can be reached."
        actions={report && <>
          <Button icon={<ArrowClockwiseIcon />} loading={loading} disabled={!!busy} onClick={() => void runTests()}>Run tests</Button>
          <Button variant="primary" icon={<CopyIcon />} onClick={() => void copyReport()}>Copy report</Button>
        </>}
      />
      {error && (
        <Banner variant="error" title="Couldn't run the tests" description={sentence(error)}
          action={<Button size="sm" onClick={() => void runTests()}>Try again</Button>} />
      )}
      {!report && loading && (
        <Card className="flex items-center justify-center gap-3 px-5 py-12">
          <Loader size="sm" aria-hidden />
          <span role="status" className="text-base text-kumo-subtle">Running tests. This takes a few seconds.</span>
        </Card>
      )}
      {!report && !loading && !error && (
        <Card>
          <Empty size="sm" icon={<ShieldCheckIcon size={32} className="text-kumo-inactive" />} title="No results yet" className="py-12"
            contents={<Button variant="primary" onClick={() => void runTests()}>Run tests</Button>} />
        </Card>
      )}
      {report && <Results report={report} busy={busy} onFix={(ids) => { setConfirming(ids); setConfirmOpen(true); }} />}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={confirming.length > 1 ? "Fix these issues?" : `${safeFixes[confirming[0] ?? ""]?.label ?? "Fix this issue"}?`}
        description={(
          <span className="grid gap-2">
            {confirming.map((id) => (
              <span key={id} className="grid gap-0.5">
                {confirming.length > 1 && <span className="font-medium text-kumo-default">{safeFixes[id]?.label}</span>}
                <span>{safeFixes[id]?.effect}</span>
              </span>
            ))}
          </span>
        )}
        confirm={confirming.length > 1 ? "Fix issues" : safeFixes[confirming[0] ?? ""]?.label ?? "Fix"}
        tone="primary"
        onConfirm={() => void applyFixes(confirming)}
      />
    </AppShell>
  );
}
