import { Children, Fragment, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, RefreshButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { InputGroup } from "@cloudflare/kumo/components/input-group";
import { Label } from "@cloudflare/kumo/components/label";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Text } from "@cloudflare/kumo/components/text";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { CaretRightIcon, CheckIcon, CopyIcon, MagnifyingGlassIcon, StarIcon, XIcon } from "@phosphor-icons/react";
import type { Device, DeviceStatus } from "../lib/types";
import { actions, failed, toasts } from "../lib/store";
import { formatDateTime, formatWhen } from "../lib/clock";
import { guardPage, navigate } from "../lib/router";
import { InfoTip } from "./tip";

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

const statusLabel: Record<DeviceStatus, string> = { online: "Ready", connected: "In use", offline: "Not reachable" };

/** A field label with a red asterisk. Pair it with `required` on the input, which tells screen readers. */
export function req(label: string) {
  // One span, so Kumo's label spacing doesn't push the asterisk away from the text.
  return (
    <span>
      {label}
      <span aria-hidden className="ml-0.5 text-kumo-danger">
        *
      </span>
    </span>
  );
}

export function deviceStatus(device: Pick<Device, "status" | "health">) {
  return device.status !== "offline" && device.health?.enabled === false ? "Stopped" : statusLabel[device.status];
}

/** A dot and a word in a list. `pill` puts it in a badge, beside a page's title. */
export function StatusBadge({ device, pill }: { device: Pick<Device, "status" | "health">; pill?: boolean }) {
  const label = deviceStatus(device);
  return (
    <Badge appearance="dot" variant={device.health?.enabled === false || device.status === "offline" ? "error" : "success"} className={pill ? "shrink-0" : "px-0 text-base font-normal ring-0"}>
      {label}
    </Badge>
  );
}

type RowActionProps = Pick<ComponentProps<typeof Button>, "disabled" | "onClick" | "icon"> & { label: string; tip?: string };

export function RowAction({ label, tip, ...props }: RowActionProps) {
  return <Tooltip content={tip ?? label} render={<Button variant="ghost" size="sm" shape="square" aria-label={label} {...props} />} />;
}

// One timer for every time on the page, so "5 minutes ago" stays true while a page is open.
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;
const clockListeners = new Set<() => void>();
function watchClock(changed: () => void) {
  clockListeners.add(changed);
  clockTimer ??= setInterval(() => { clockNow = Date.now(); clockListeners.forEach(l => l()); }, 20_000);
  return () => {
    clockListeners.delete(changed);
    if (clockListeners.size) return;
    clearInterval(clockTimer);
    clockTimer = undefined;
  };
}

/** When something happened (lib/clock.ts formatWhen), with the full date and time on hover. `inline` is for the middle of a sentence. */
export function LocalTimestamp({ timestamp, inline }: { timestamp: string | number; inline?: boolean }) {
  useSyncExternalStore(watchClock, () => clockNow);
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  return <time dateTime={date.toISOString()} title={formatDateTime(date)}>{formatWhen(date, Date.now(), inline)}</time>;
}

/**
 * The x every dialog has. It does what Escape and Cancel do and never confirms. Put it last in the dialog: it sits in
 * the top corner, and the first field or button still gets the focus. Give the title room with `pr-8`. It has no
 * tooltip: in a dialog without fields it gets the focus, and the first Escape would only close the tooltip.
 */
export function DialogClose({ disabled }: { disabled?: boolean }) {
  return (
    <Dialog.Close render={<Button type="button" variant="ghost" size="sm" shape="square" aria-label="Close dialog" disabled={disabled} icon={<XIcon />} className="absolute top-3 right-3" />} />
  );
}

/** A dialog's title and text, clear of the x in its corner. */
export function DialogHeader({ title, description }: { title: ReactNode; description?: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">{title}</Dialog.Title>
      {description && <Dialog.Description className="text-base text-kumo-subtle [overflow-wrap:anywhere]">{description}</Dialog.Description>}
    </div>
  );
}

/** The x of a banner, for its `action`. */
export function BannerClose({ onClick, label = "Close message" }: { onClick: () => void; label?: string }) {
  return <Banner.Action variant="ghost" shape="square" aria-label={label} title="Close" icon={<XIcon />} onClick={onClick} />;
}

/** On a phone a banner's buttons go under its text, not beside it. */
export const BANNER_WRAP = "max-sm:[&>div]:flex-wrap max-sm:[&>div]:justify-end max-sm:[&>div]:gap-y-2";

/**
 * A banner people can close. It comes back when its text changes, or when what it says ends and happens again, because
 * then it says something new. Not for what must stay seen, such as a lost connection.
 */
export function DismissibleBanner({ show = true, action, onDismiss, ...banner }: Omit<ComponentProps<typeof Banner>, "action"> & { show?: boolean; action?: ReactNode; onDismiss?: () => void }) {
  const text = `${banner.title ?? ""}\n${typeof banner.description === "string" ? banner.description : ""}`;
  const [closed, setClosed] = useState<string>();
  useEffect(() => { if (!show) setClosed(undefined); }, [show]);
  if (!show || closed === text) return null;
  return <Banner {...banner} className={cx(!!action && BANNER_WRAP, banner.className)} action={<>{action}<BannerClose onClick={() => { setClosed(text); onDismiss?.(); }} /></>} />;
}

export function DashboardRefreshButton() {
  const [refreshing, setRefreshing] = useState(false);

  async function refresh() {
    setRefreshing(true);
    try {
      await actions.refreshDashboard();
    } catch (error) {
      failed("Couldn't refresh devices", error);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <RefreshButton
      variant="secondary"
      aria-label="Refresh devices"
      title={refreshing ? "Refreshing devices" : "Refresh devices"}
      disabled={refreshing}
      aria-busy={refreshing}
      onClick={refresh}
    />
  );
}

/** Run-on metadata separated by 1×12 px vertical rules, never dots. */
export function Meta({ children, className }: { children: ReactNode; className?: string }) {
  const items = Children.toArray(children).filter(Boolean);
  return (
    <div className={cx("flex flex-wrap items-center gap-2 text-base text-kumo-subtle empty:hidden", className)}>
      {items.map((c, i) => (
        <Fragment key={i}>
          {i > 0 && <span aria-hidden className="h-3 w-px bg-kumo-line" />}
          <span>{c}</span>
        </Fragment>
      ))}
    </div>
  );
}

export function PageHeader({ title, description, actions, children }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="grid min-w-0 flex-1 basis-28 gap-1.5">
        <Text as="h1" variant="heading" size="lg" DANGEROUS_className="text-2xl leading-8">
          {title}
        </Text>
        {description && <Text variant="secondary">{description}</Text>}
        {children}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A section's heading. `tip` waits behind Kumo's info button, for the few things a heading can't say. */
export function SectionTitle({ title, tip, id }: { title: string; tip?: string; id?: string }) {
  return (
    <div className="flex items-center gap-1">
      <Text as="h2" variant="heading"><span id={id}>{title}</span></Text>
      {tip && <InfoTip about={`About ${title}`} tip={tip} />}
    </div>
  );
}

export function SectionHeading({ title, actions }: { title: string; actions?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <SectionTitle title={title} />
      {actions}
    </div>
  );
}

export function SearchInput({ label, value, onChange, className }: { label: string; value: string; onChange: (v: string) => void; className?: string }) {
  return (
    <InputGroup className={className}>
      <InputGroup.Addon>
        <MagnifyingGlassIcon />
      </InputGroup.Addon>
      <InputGroup.Input aria-label={label} placeholder={label} value={value} onChange={(e) => onChange(e.currentTarget.value)} type="search" autoComplete="off" />
    </InputGroup>
  );
}

/** Copies text and says whether it worked. Browsers without a clipboard, or that refuse it, get the older way. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Beside the focused element, so it also works inside a dialog that keeps the focus.
    const box = document.createElement("textarea");
    box.value = text;
    box.readOnly = true;
    box.style.cssText = "position:fixed;top:0;opacity:0";
    const from = document.activeElement as HTMLElement | null;
    (from?.parentElement ?? document.body).append(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { /* not allowed here either */ }
    box.remove();
    from?.focus?.();
    return ok;
  }
}

/** Copy button that swaps to a green check for 1.5 s. */
export function CopyButton({ text, label = "Copy address" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <>
      <span role="status" className="sr-only">{done && "Copied"}</span>
      <Tooltip
        content={done ? "Copied" : label}
        render={
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            aria-label={label}
            icon={done ? <CheckIcon className="text-kumo-success" /> : <CopyIcon />}
            onClick={async () => {
              if (await copyText(text)) setDone(true);
              else toasts.add({ title: "Couldn't copy", description: "Select the text and copy it manually.", variant: "error", timeout: 6000 });
            }}
          />
        }
      />
    </>
  );
}

/**
 * A page with no sidebar, such as sign in: its content sits in the middle and the page scrolls when the window is too
 * short. Auto margins center the content only when the viewport has room.
 */
export function PageCenter({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <main className="h-dvh overflow-y-auto bg-kumo-canvas">
      <div className={cx("flex min-h-dvh flex-col items-center p-4", className)}>
        <div className="my-auto grid w-full justify-items-center">{children}</div>
      </div>
    </main>
  );
}

/** A value in a bordered monospace box with a copy button, like the name Cloudflare asks you to copy before a delete. */
export function CopyableValue({ value, label, className }: { value: string; label: string; className?: string }) {
  return (
    <div className={cx("flex min-w-0 items-center justify-between gap-2 rounded-lg border border-kumo-line bg-kumo-recessed py-1.5 pr-1.5 pl-3", className)}>
      <code className="min-w-0 flex-1 font-mono text-sm break-all text-kumo-default select-all">{value}</code>
      <CopyButton text={value} label={label} />
    </div>
  );
}

export function PinToggle({ pinned, onToggle, size = "sm", name }: { pinned: boolean; onToggle: () => void; size?: "sm" | "base"; name: string }) {
  const label = pinned ? `Unpin ${name}` : `Pin ${name} to the sidebar`;
  return (
    <Tooltip
      content={pinned ? "Unpin" : "Pin to sidebar"}
      render={
        <Button
          variant={size === "sm" ? "ghost" : "secondary"}
          size={size}
          shape="square"
          aria-label={label}
          aria-pressed={pinned}
          onClick={onToggle}
          icon={<StarIcon weight={pinned ? "fill" : "regular"} className={pinned ? "text-kumo-star" : undefined} />}
        />
      }
    />
  );
}

/** A card list. Rows added to or removed from it animate (packages/ui/list-motion.ts). */
export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <LayerCard data-motion-list="" className={cx("overflow-visible p-0", className)}>
      {children}
    </LayerCard>
  );
}

/** Row inside a card list with hairline dividers. */
export function Row({ children, className }: { children: ReactNode; className?: string }) {
  return <div data-list-row="" className={cx("flex min-h-12 items-center gap-4 border-t border-kumo-hairline px-4 py-2.5 first:border-t-0", className)}>{children}</div>;
}

export function Avatar({ initials }: { initials: string }) {
  return (
    <span aria-hidden className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-kumo-tint text-xs font-medium text-kumo-default">
      {initials}
    </span>
  );
}

// ---------- confirm dialog ----------

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirm,
  tone = "destructive",
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description?: ReactNode;
  confirm: string;
  tone?: "destructive" | "primary";
  onConfirm: () => void;
}) {
  // What it asks about is often gone once it is confirmed. It keeps its words while it closes.
  const words = useRef({ title, description, confirm });
  if (open) words.current = { title, description, confirm };
  ({ title, description, confirm } = words.current);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-5 sm:p-8">
        <DialogHeader title={title} description={description} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant={tone}
            onClick={() => {
              onConfirm();
              onOpenChange(false);
            }}
          >
            {confirm}
          </Button>
        </div>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}

// ---------- settings ----------

export function SettingsSection({ title, tip, children, action }: { title: string; tip?: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <SectionTitle title={title} tip={tip} />
        {action}
      </div>
      <Card>{children}</Card>
    </section>
  );
}

export function SettingRow({ label, help, tip, children }: { label: string; help?: string; tip?: string; children: ReactNode }) {
  return (
    <Row className="min-h-12 flex-wrap justify-between gap-x-3 gap-y-2">
      <div className="grid min-w-0 flex-1 basis-24 gap-0.5">
        {tip ? (
          <Label className="font-normal text-kumo-default">{label}<InfoTip about={`About ${label}`} tip={tip} /></Label>
        ) : (
          <span className="text-base text-kumo-default">{label}</span>
        )}
        {help && <span className="text-base text-kumo-subtle">{help}</span>}
      </div>
      <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">{children}</div>
    </Row>
  );
}

/**
 * The one Save for a settings page. It stays at the bottom of the window, in line with the content column, and appears while something is unsaved. `problem` explains why saving is blocked.
 */
export function SaveBar({ dirty, saving, problem, onSave, onDiscard }: { dirty: boolean; saving?: boolean; problem?: string; onSave: () => void; onDiscard: () => void }) {
  const [leaving, setLeaving] = useState("");
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!dirty) return;
    const release = guardPage(to => { setLeaving(to); setAsking(true); });
    // Closing or reloading the tab: the browser asks in its own words.
    const unload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", unload);
    return () => {
      release();
      window.removeEventListener("beforeunload", unload);
    };
  }, [dirty]);
  if (!dirty && !saving && !problem) return null;
  return (
    <>
    <div className="sticky bottom-0 z-10 -mb-10 flex flex-wrap items-center justify-end gap-x-4 gap-y-2 border-t border-kumo-line bg-kumo-canvas py-4">
      <span role="status" className={cx("min-w-0 flex-1 text-base", problem ? "text-kumo-danger" : "text-kumo-subtle")}>
        {problem ?? "You have unsaved changes."}
      </span>
      <div className="flex gap-2">
        <Button disabled={saving} onClick={onDiscard}>Discard</Button>
        <Button variant="primary" loading={saving} disabled={saving || !!problem} onClick={onSave}>Save changes</Button>
      </div>
    </div>
    <ConfirmDialog open={asking} onOpenChange={setAsking} title="Leave without saving?" description="Your changes on this page will be lost."
      confirm="Leave without saving" onConfirm={() => { onDiscard(); navigate(leaving, { leave: true }); }} />
    </>
  );
}

/** Rarely needed options, closed until opened. */
export function AdvancedSection({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="grid gap-4">
      <Collapsible.Trigger render={<Button variant="ghost" className="justify-self-start" icon={<CaretRightIcon className={open ? "rotate-90" : undefined} />} />}>
        Advanced
      </Collapsible.Trigger>
      <Collapsible.Panel className="grid gap-6">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}

