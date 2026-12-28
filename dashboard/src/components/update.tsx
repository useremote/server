import { Fragment, useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ArrowCircleUpIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { buildLabel, parseNotes, type Inline } from "@remote/shared/releases";
import { DialogClose, SettingRow } from "./common";
import { call } from "../lib/remote-backend";
import { actions, getState, snapshot, useStore } from "../lib/store";
import { formatDate } from "../lib/clock";
import type { Release, ReleaseCheck } from "../lib/types";
import { isAdmin } from "../lib/access";

const CHECK_EVERY_MS = 30 * 60 * 1000;

/** Asks GitHub again now, whether or not automatic checks are on. The server limits how often. */
async function refreshUpdates() {
  await snapshot.keep(
    call<ReleaseCheck>("POST", "/api/update/check").catch((e): ReleaseCheck => ({ current: getState().releases?.current ?? "", releases: [], checkedAt: Date.now(), error: e instanceof Error ? e.message : String(e) })),
    (releases) => ({ releases }),
  );
}

/** Asks the server for new releases while the Owner or an Admin is signed in (remote-backend skips Users). Renders nothing. */
export function UpdateWatcher() {
  const checkUpdates = useStore((s) => s.personal.check_updates);
  useEffect(() => {
    void actions.checkForUpdates();
    const timer = setInterval(() => void actions.checkForUpdates(), CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [checkUpdates]);
  return null;
}

function Text({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.code ? (
          <code key={i} className="rounded bg-kumo-tint px-1 py-px font-mono text-[0.9em]">
            {p.text}
          </code>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}

function Notes({ markdown }: { markdown: string }) {
  const blocks = parseNotes(markdown);
  if (!blocks.length) return <p className="m-0 text-base text-kumo-subtle">No notes for this release.</p>;
  return (
    <div className="grid gap-2 text-base text-kumo-default">
      {blocks.map((b, i) =>
        b.kind === "heading" ? (
          <h4 key={i} className="m-0 pt-1 text-base font-semibold">
            <Text parts={b.text} />
          </h4>
        ) : b.kind === "list" ? (
          <ul key={i} className="m-0 grid list-disc gap-1 pl-5 marker:text-kumo-subtle">
            {b.items.map((item, j) => (
              <li key={j}>
                <Text parts={item} />
              </li>
            ))}
          </ul>
        ) : (
          <p key={i} className="m-0">
            <Text parts={b.text} />
          </p>
        ),
      )}
    </div>
  );
}

/** Every release since this version, newest first, as T3 Code shows its changelog. */
export function ReleaseLog({ releases }: { releases: Release[] }) {
  return (
    <div className="max-h-[min(50vh,380px)] overflow-y-auto rounded-lg bg-kumo-recessed ring ring-kumo-line">
      {releases.map((r, i) => (
        <section key={r.version} className="grid gap-2 border-t border-kumo-hairline px-4 py-3 first:border-t-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-base font-semibold text-kumo-default">{r.name}</h3>
            {i === 0 && <Badge variant="info">Latest</Badge>}
            <span className="flex-1" />
            {r.publishedAt && <span className="text-sm text-kumo-subtle">{formatDate(r.publishedAt)}</span>}
          </div>
          <Notes markdown={r.notes} />
        </section>
      ))}
    </div>
  );
}

/** Whether the sidebar has something to say about updates: one is out, or the check is failing. For the Owner and Admins. */
export function useUpdateNotice() {
  const admin = useStore((s) => isAdmin(s.me));
  const check = useStore((s) => s.releases);
  return admin && !!check && (check.releases.length > 0 || !!check.error);
}

/** Beside Settings in the sidebar footer, only while useUpdateNotice is true. Otherwise updates are under Settings > Server. */
export function UpdateButton({ tooltipSide, className }: { tooltipSide?: "top" | "right"; className?: string }) {
  const notice = useUpdateNotice();
  const check = useStore((s) => s.releases);
  const [open, setOpen] = useState(false);
  const latest = check?.releases[0];
  const label = latest ? `Update available: ${latest.version}` : "Couldn't check for updates";
  return (
    <>
      {notice && <div className={className}>
        <Tooltip content={label} side={tooltipSide} render={<Button variant="ghost" shape="square" aria-label={label}
          icon={latest ? <ArrowCircleUpIcon /> : <WarningCircleIcon className="text-kumo-warning" />} onClick={() => setOpen(true)} />} />
      </div>}
      {/* Stays when the button goes, so a check that works again doesn't close the dialog. */}
      <UpdateDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

/**
 * The dashboard can't replace itself: Remote Server on the server computer installs updates. So a newer release is
 * shown with what is new and where to install it.
 */
function UpdateDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const check = useStore((s) => s.releases);
  const [checking, setChecking] = useState(false);
  const releases = check?.releases ?? [];
  const error = check?.error ?? "";
  // Keep the last release while the dialog animates closed, even if a later check clears the list.
  const [shown, setShown] = useState<Release[]>(releases);
  useEffect(() => {
    setShown(releases);
  }, [check]);
  const latest = shown[0];
  // The server also sets `blocked` to say where updates are installed. Only a missing key means releases go unverified.
  const noKey = !!check?.blocked?.includes("signing key");

  const refresh = async () => {
    setChecking(true);
    await refreshUpdates();
    setChecking(false);
  };
  useEffect(() => { if (open && !releases.length && !checking) void refresh(); }, [open]);

  const says = latest ? "Open Remote Server on the server computer and choose Update."
    : checking || !check ? "Checking for updates…"
    : error || noKey ? "" : check.buildChannel === "development" ? check.blocked ?? "" : "Remote is up to date.";
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog size={latest ? "lg" : "base"} className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-5 sm:p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold">{latest ? "New version available" : "Updates"}</Dialog.Title>
          {says && <Dialog.Description className="text-base text-kumo-subtle" role="status">{says}</Dialog.Description>}
        </div>
        {check?.current && <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-base">
          <dt className="text-kumo-subtle">Installed</dt>
          <dd className="m-0 text-kumo-default">{check.current}</dd>
          {latest && <>
            <dt className="text-kumo-subtle">Latest</dt>
            <dd className="m-0 text-kumo-default">{latest.version}</dd>
          </>}
        </dl>}
        {error && !checking && <Banner variant="error" size="sm" title="Couldn't check for updates" description={error} />}
        {!error && !latest && noKey && <Banner variant="alert" size="sm" title="Releases can't be verified" description={check?.blocked} />}
        {shown.length > 0 && <ReleaseLog releases={shown} />}
        <div className="flex flex-wrap justify-end gap-2">
          {latest
            ? <LinkButton href={latest.url} external>View on GitHub</LinkButton>
            : <Button loading={checking} onClick={() => void refresh()}>Check again</Button>}
        </div>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}

/** The installed version, a row of the server's settings. */
export function VersionRow() {
  const admin = useStore((s) => isAdmin(s.me));
  const check = useStore((s) => s.releases);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (admin && !check?.channel) void snapshot.keep(call<ReleaseCheck>("GET", "/api/update"), (releases) => ({ releases })).catch(() => {});
  }, []);
  const build = check?.buildChannel;
  if (!admin) return null;
  return (
    <SettingRow label="Installed version">
      {check?.current && <span className="text-base text-kumo-default">{build ? buildLabel(check.current, build) : check.current}</span>}
      <Button onClick={() => setOpen(true)}>{check?.releases.length ? "View update" : "Check for updates"}</Button>
      <UpdateDialog open={open} onOpenChange={setOpen} />
    </SettingRow>
  );
}
