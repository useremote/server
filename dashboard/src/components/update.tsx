import { Fragment, useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Select } from "@cloudflare/kumo/components/select";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ArrowCircleUpIcon, ArrowClockwiseIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { CHANNELS, CHANNEL_INFO, buildLabel, isChannel, parseNotes, type Channel, type Inline } from "@remote/shared/releases";
import { SettingRow, SettingsSection } from "./common";
import { call, withStepUp } from "../lib/remote-backend";
import { actions, getState, snapshot, useStore } from "../lib/store";
import { formatDate, formatDateTime, formatTime } from "../lib/clock";
import type { Release, ReleaseCheck } from "../lib/types";
import { isAdmin } from "../lib/access";

const DEPLOY_STEPS = "Deploy the new release tag, then restart the dashboard server.";
const CHECK_EVERY_MS = 30 * 60 * 1000;

/** "Today, 2:05 PM" or "Dec 12, 2026, 2:05 PM". */
function checkedWhen(ms: number | undefined) {
  if (!ms) return "Not yet";
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? `Today, ${formatTime(d)}` : formatDateTime(d);
}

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

/**
 * Always sits beside Settings in the sidebar footer. Its icon says whether a release is out or the check is failing.
 * The dashboard runs from the owner's deployment and cannot replace itself, so a newer release is shown as
 * information with the steps to update the deployment, never as an install action.
 */
export function UpdateButton({ tooltipSide }: { tooltipSide?: "top" | "right" } = {}) {
  // Update checks are for the Owner and Admins: the server refuses anyone else.
  const admin = useStore((s) => isAdmin(s.me));
  return admin ? <ReleaseButton tooltipSide={tooltipSide} /> : null;
}

function ReleaseButton({ tooltipSide }: { tooltipSide?: "top" | "right" }) {
  const check = useStore((s) => s.releases);
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const releases = check?.releases ?? [];
  const error = check?.error ?? "";
  // Keep the last release while the dialog animates closed, even if a later check clears the list.
  const [shown, setShown] = useState<Release[]>(releases);
  useEffect(() => {
    setShown(releases);
  }, [check]);
  const latest = shown[0];
  // The server also sets `blocked` to say the dashboard cannot install itself; only a missing key means releases go unverified.
  const noKey = !!check?.blocked?.includes("signing key");

  const refresh = async () => {
    setChecking(true);
    await refreshUpdates();
    setChecking(false);
  };
  const openDialog = () => {
    setOpen(true);
    if (!releases.length && !checking) void refresh();
  };

  const [label, icon] = releases.length
    ? [`Update available: ${releases[0]!.version}`, <ArrowCircleUpIcon />]
    : error
      ? ["Couldn't check for updates", <WarningCircleIcon className="text-kumo-warning" />]
      : ["Check for updates", <ArrowClockwiseIcon />];

  return (
    <>
      <Tooltip content={label} side={tooltipSide} render={<Button variant="ghost" shape="square" aria-label={label} icon={icon} onClick={openDialog} />} />
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog size="lg" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-8">
          <div className="flex items-start gap-3">
            <div className="grid flex-1 gap-1.5">
              <Dialog.Title className="text-lg font-semibold">{latest ? "New version available" : "Updates"}</Dialog.Title>
              <Dialog.Description className="text-base text-kumo-subtle">
                {latest ? `Remote ${latest.version} is out. Your dashboard is on ${check?.current || "an unknown version"}.` : error ? "The last check didn't finish." : check ? "No verified update is available." : "Checking GitHub for releases."}
              </Dialog.Description>
            </div>
            <Tooltip
              content="Check now"
              render={<Button variant="ghost" shape="square" aria-label="Check for updates now" icon={<ArrowClockwiseIcon />} loading={checking} onClick={() => void refresh()} />}
            />
          </div>
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-base">
            <dt className="text-kumo-subtle">Installed</dt>
            <dd className="m-0 text-kumo-default">{check?.current || "Unknown"}</dd>
            <dt className="text-kumo-subtle">Latest</dt>
            <dd className="m-0 text-kumo-default">{latest?.version ?? (check && !error && !noKey ? check.current : "Unknown")}</dd>
            <dt className="text-kumo-subtle">Channel</dt>
            <dd className="m-0 text-kumo-default">{CHANNEL_INFO[check?.channel ?? "stable"].label}</dd>
            <dt className="text-kumo-subtle">Last checked</dt>
            <dd className="m-0 text-kumo-default">{checking ? "Checking now" : checkedWhen(check?.checkedAt)}</dd>
          </dl>
          {error && <Banner variant="error" size="sm" title="Couldn't check for updates" description={error} />}
          {!error && latest && (
            <div className="grid gap-1 rounded-lg bg-kumo-recessed px-4 py-3 text-base ring ring-kumo-line">
              <h3 className="m-0 text-base font-semibold text-kumo-default">Update the deployment</h3>
              <p className="m-0 text-kumo-subtle">{`${DEPLOY_STEPS} Remote can't install ${latest.version} from this page.`}</p>
            </div>
          )}
          {!error && !latest && noKey && <Banner variant="alert" size="sm" title="Releases can't be verified" description={check?.blocked} />}
          {shown.length > 0 && <ReleaseLog releases={shown} />}
          <div className="flex flex-wrap items-center gap-2">
            {latest && (
              <LinkButton variant="ghost" href={latest.url} external>
                View on GitHub
              </LinkButton>
            )}
            <span className="flex-1" />
            <Button onClick={() => setOpen(false)}>Close</Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </>
  );
}

/**
 * Settings > General, owner only: the installed version and the channel it was built from, and the release channel to
 * follow. Switching to a more stable channel offers nothing older: the dashboard keeps its version until that channel
 * has a newer one.
 */
export function UpdateChannelSection({ locked = false }: { locked?: boolean }) {
  const admin = useStore((s) => isAdmin(s.me));
  return admin ? <ChannelSection locked={locked} /> : null;
}

function ChannelSection({ locked }: { locked: boolean }) {
  const check = useStore((s) => s.releases);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!locked && !check?.channel) void snapshot.keep(call<ReleaseCheck>("GET", "/api/update"), (releases) => ({ releases })).catch(() => {});
  }, []);
  const channel: Channel = check?.channel ?? "stable";
  const build = check?.buildChannel;

  const choose = async (value: unknown) => {
    if (locked || !isChannel(value) || value === channel) return;
    setSaving(true);
    setError("");
    try {
      // A less stable channel needs a recent sign-in; the server asks and this retries once after confirming.
      const put = () => call<ReleaseCheck>("PUT", "/api/update/channel", { channel: value });
      await snapshot.keep(withStepUp(put, "Following less tested releases needs a recent sign-in."), (releases) => ({ releases }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection title="Updates">
      <SettingRow label="Installed version">
        <span className="text-base text-kumo-default">{check?.current && build ? buildLabel(check.current, build) : "Unknown"}</span>
      </SettingRow>
      <SettingRow label="Update channel" help={error || (build === "development" ? CHANNEL_INFO.development.description : CHANNEL_INFO[channel].description)}>
        <Select<Channel>
          aria-label="Update channel"
          className="w-56"
          value={channel}
          disabled={locked || saving || !check?.channel}
          loading={saving}
          renderValue={(value) => CHANNEL_INFO[value].label}
          onValueChange={(value) => void choose(value)}
        >
          {CHANNELS.map((c) => (
            <Select.Option key={c} value={c}>
              <span className="grid gap-0.5 py-0.5">
                <span>{CHANNEL_INFO[c].label}</span>
                <span className="text-sm text-kumo-subtle">{CHANNEL_INFO[c].description}</span>
              </span>
            </Select.Option>
          ))}
        </Select>
      </SettingRow>
    </SettingsSection>
  );
}
