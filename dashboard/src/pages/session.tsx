import { Keys } from "@remote/ui/keys";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { MenuAction } from "../components/menu-action";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Text } from "@cloudflare/kumo/components/text";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import {
  ArrowsInIcon,
  ArrowsOutIcon,
  CaretDownIcon,
  ChartLineIcon,
  CommandIcon,
  DotsThreeIcon,
  KeyReturnIcon,
  MouseSimpleIcon,
  PowerIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
} from "@phosphor-icons/react";
import type { Access } from "../lib/types";
import { defaultConnectAccess, mainAccess } from "../lib/access";
import { MonitorPicker } from "../components/monitor-picker";
import { Participants } from "../components/participants";
import { applyViewerSettings, hasPendingStreamSettings, restartStream, videoKey, type ViewerPhase, type ViewerStats } from "../lib/stream";
import { backend } from "../lib/backend";
import { timing } from "../lib/stream-adapt";
import { connectUnavailable, leaveTarget, startConnect } from "./connect";
import { SecureDesktopBanner } from "../components/secure-desktop";
import { LockScreenView } from "../components/lock-screen";
import { PermissionPrompt } from "../components/permission-prompts";
import { TouchKeyboard } from "../components/touch-keyboard";
import { Redirect, navigate } from "../lib/router";
import { actions, deviceById, getState, setState, toasts, useStore } from "../lib/store";
import { deviceIcon } from "../lib/icons";
import { Meta, cx } from "../components/common";
import { Tip } from "../components/tip";
import { AccessPill } from "../components/access-countdown";
import { ShortcutReferenceDialog } from "../components/shortcut-reference";
import { TransferMenu, TransferOverlay } from "../components/transfer";
import { StreamControls, StreamStatsPanel, StreamStatus } from "../components/stream-panels";
import { combos } from "../lib/shortcuts";
import { BRAND } from "../lib/brand";

const keys: [string, string][] = combos.map(c => [c.label, c.id]);

function ToolButton({ label, icon, onClick, pressed, disabled, reason }: { disabled?: boolean; label: string; icon: ReactNode; onClick?: () => void; pressed?: boolean; reason?: string }) {
  const button = <Button variant="ghost" shape="square" aria-label={label} aria-description={disabled ? reason : undefined} disabled={disabled} aria-pressed={pressed} icon={icon} onClick={onClick} className={cx(pressed && "bg-kumo-tint")} />;
  if (disabled && reason) return (
    <Tip content={`${label}. ${reason}`} side="bottom">
      <span className="inline-flex" tabIndex={0} role="group" aria-label={label + ". " + reason}>{button}</span>
    </Tip>
  );
  return <Tooltip content={label} side="bottom" render={button} />;
}

function SendKeysMenu({ deviceId }: { deviceId: string }) {
  const send = (k: string) => actions.sendKeys(deviceId, k);
  return (
    <DropdownMenu>
      <Tooltip content="Send keys" side="bottom" render={<DropdownMenu.Trigger render={<Button variant="ghost" shape="square" aria-label="Send keys" icon={<KeyReturnIcon />} />} />} />
      <DropdownMenu.Content align="end" className="w-72">
        {keys.map(([label, combo]) => (
          <DropdownMenu.Item key={label} onClick={() => send(combo)}>
            <span className="flex w-full items-center justify-between gap-4">
              {label}
              <span className="text-sm text-kumo-subtle">{combo}</span>
            </span>
          </DropdownMenu.Item>
        ))}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

/** The device's name, which switches to another one when there is one to switch to. */
function DeviceName({ id, name }: { id: string; name: string }) {
  const devices = useStore(s => s.devices);
  const others = devices.filter(d => d.id !== id && !connectUnavailable(d));
  if (!others.length) return <Text as="h1" bold truncate DANGEROUS_className="min-w-0">{name}</Text>;
  return (
    <h1 className="min-w-0">
      <DropdownMenu>
        <DropdownMenu.Trigger render={<Button variant="ghost" className="min-w-0 max-w-full px-1.5" aria-label={`${name}. Switch device`} />}>
          <span className="min-w-0 truncate">{name}</span>
          <CaretDownIcon aria-hidden className="shrink-0 text-kumo-subtle" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" className="max-h-[75svh] w-64 overflow-y-auto">
          <DropdownMenu.Group>
            <DropdownMenu.Label>Switch to</DropdownMenu.Label>
            {others.map(d => {
              const Icon = deviceIcon(d.type);
              return (
                <DropdownMenu.Item key={d.id} icon={<Icon />} onClick={() => {
                  const target = deviceById(d.id);
                  if (target) startConnect(target.id, mainAccess(target.access));
                }}>
                  {d.name}
                </DropdownMenu.Item>
              );
            })}
          </DropdownMenu.Group>
        </DropdownMenu.Content>
      </DropdownMenu>
    </h1>
  );
}

// ---------- page ----------

const phaseVariant = (phase: ViewerPhase) => (phase === "Connected" ? "success" : phase === "Disconnected" ? "error" : phase === "Approval" ? "warning" : "neutral");
const phaseLabel: Partial<Record<ViewerPhase, string>> = { Approval: "Waiting for approval", Adapting: "Restarting" };

export function SessionPage({ id, requestedAccess = defaultConnectAccess }: { id: string; requestedAccess?: Access }) {
  useEffect(() => {
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key?.startsWith("remote.monitors.")) localStorage.removeItem(key);
      }
    } catch { /* Storage may be unavailable. */ }
  }, []);

  const device = useStore((s) => s.devices.find((d) => d.id === id));
  const expiresAt = useStore((s) => s.me?.expiresAt);
  const settings = useStore((s) => s.sessionSettings[id] ?? s.sessionDefaults);
  const stats = useStore((s) => s.streamStats[id]) as ViewerStats | undefined;
  const connected = stats?.phase === "Connected";
  const access = stats?.access;
  const canInput = connected && stats.permissions?.input === true;
  const canSendKeys = canInput && access !== "view" && stats.permissions?.elevated === true;
  const virtualDisplay = device?.health?.virtualDisplay;
  const selected = stats?.displayId ?? device?.settings.displayId ?? -1;
  const streamRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(!!document.fullscreenElement);
  const [locked, setLocked] = useState(false);
  const [toolbarHidden, setToolbarHidden] = useState(!!document.fullscreenElement);
  const [hint, setHint] = useState(false);
  const [holding, setHolding] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  // Local mute is independent of the host speaker setting.
  const playAudio = !settings.playback_muted;
  const setPlayAudio = (on: boolean) => actions.setSessionSetting(id, "playback_muted", !on);
  // A phone or tablet brings its own keyboard up by button.
  const [touch] = useState(() => navigator.maxTouchPoints > 0);
  // A link or reload that lands here while the device is off goes to its page, which says so and can wake it.
  const [cold] = useState(() => {
    const phase = (getState().streamStats[id] as ViewerStats | undefined)?.phase;
    return deviceById(id)?.status === "offline" && (!phase || phase === "Disconnected");
  });
  useEffect(() => {
    if (!cold) return;
    toasts.add({ title: `${deviceById(id)?.name} is offline`, description: "Turn it on and start Remote Connect on it.", timeout: 8000 });
    navigate(`/devices/${id}`, { replace: true });
  }, []);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    document.title = `${device?.name ?? "Session"} | ${BRAND}`;
  }, [device?.name]);

  const lockUnavailable = !connected ? "Connect first." : !canInput ? "This session cannot send input." : !screenRef.current?.requestPointerLock ? "This browser cannot lock the mouse." : "";
  const lockMouse = useCallback(async () => {
    const el = screenRef.current;
    if (!el || !canInput) return;
    try {
      await (el.requestPointerLock as (o?: { unadjustedMovement?: boolean }) => Promise<void>)({ unadjustedMovement: true });
    } catch {
      try {
        await el.requestPointerLock();
      } catch {
        toasts.add({ title: "The browser did not lock the mouse", timeout: 5000 });
      }
    }
  }, [canInput]);
  const toggleLock = () => {
    if (document.pointerLockElement) document.exitPointerLock?.();
    else void lockMouse();
  };

  const enterFullscreen = async () => {
    try {
      await rootRef.current?.requestFullscreen();
      const kb = (navigator as Navigator & { keyboard?: { lock?: (keys?: string[]) => Promise<void> } }).keyboard;
      // Every key goes to the computer, Escape included, so a single press doesn't drop full screen.
      const held = await (kb?.lock?.() ?? Promise.reject())
        .then(() => true)
        .catch(() => false);
      if (held) {
        setHint(true);
        setTimeout(() => setHint(false), 5000);
      }
      setToolbarHidden(true);
    } catch {
      toasts.add({ title: "Full screen isn't available in this browser", timeout: 5000 });
    }
  };

  const exitFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  };

  useEffect(() => {
    const onFs = () => {
      const on = !!document.fullscreenElement;
      setFullscreen(on);
      if (!on) {
        setToolbarHidden(false);
        (navigator as Navigator & { keyboard?: { unlock?: () => void } }).keyboard?.unlock?.();
      }
    };
    const onLock = () => setLocked(document.pointerLockElement === screenRef.current);
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("pointerlockchange", onLock);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      document.removeEventListener("pointerlockchange", onLock);
    };
  }, []);

  // Ctrl+Shift+Alt+X leaves full screen. Holding Esc for 1 s brings the toolbar back and frees a locked mouse.
  useEffect(() => {
    if (!fullscreen && !locked) return;
    const down = (e: KeyboardEvent) => {
      if (fullscreen && e.code === "KeyX" && e.ctrlKey && e.shiftKey && e.altKey) {
        e.preventDefault();
        exitFullscreen();
        return;
      }
      if (e.key !== "Escape" || e.repeat || holdTimer.current) return;
      setHolding(true);
      holdTimer.current = setTimeout(() => {
        document.exitPointerLock?.();
        setToolbarHidden(false);
        setHolding(false);
        holdTimer.current = null;
      }, 1000);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (holdTimer.current) clearTimeout(holdTimer.current);
      holdTimer.current = null;
      setHolding(false);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [fullscreen, locked]);

  // ? opens the shortcut reference, but never while typing in a field, inside the picture or over a dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest("input, textarea, select, canvas, [contenteditable], [role=textbox], [role=combobox], [role=dialog], [role=alertdialog]")) return;
      if (document.querySelector("[role=dialog], [role=alertdialog]")) return;
      e.preventDefault();
      setReferenceOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Volume, mute and scaling apply to the open stream without reconnecting.
  useEffect(() => applyViewerSettings(id), [id, settings, connected]);

  // Settings the stream takes only when it starts are applied by restarting it, once the choice has settled.
  const pending = hasPendingStreamSettings(stats, settings);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => restartStream(id), timing.applyMs);
    return () => clearTimeout(timer);
  }, [pending, videoKey(settings)]);

  useEffect(() => {
    if (!canInput && document.pointerLockElement && document.pointerLockElement === screenRef.current) document.exitPointerLock?.();
  }, [canInput]);

  // A new stream after this one ended, at the access level the last one had.
  const lastAccess = useRef<Access>(requestedAccess);
  if (access) lastAccess.current = access;
  const [again, setAgain] = useState(0);
  const reconnect = () => {
    // Forget how the last stream ended, or mounting would show it again.
    setState((s) => ({ streamStats: Object.fromEntries(Object.entries(s.streamStats).filter(([key]) => key !== id)) }));
    setAgain((n) => n + 1);
  };

  // A stream that ran out of retries because the computer went away starts again by itself once it is back.
  const ready = !!device && device.status !== "offline" && device.health?.enabled !== false;
  const wasReady = useRef(ready);
  useEffect(() => {
    if (ready && !wasReady.current && stats?.phase === "Disconnected" && stats.retryable) reconnect();
    wasReady.current = ready;
  }, [ready, stats?.phase, stats?.retryable]);

  // The stream client renders into this element.
  useEffect(() => {
    if (cold || !streamRef.current || !deviceById(id)) return;
    return backend.mountStream(id, streamRef.current, again ? lastAccess.current : requestedAccess) ?? undefined;
  }, [id, requestedAccess, again]);

  if (!device) return <Redirect to="/devices" />;

  const DevIcon = deviceIcon(device.type);
  const end = async () => {
    await actions.endOwnSession(device.id);
    exitFullscreen();
    navigate(leaveTarget(device.id));
  };
  const statsOpen = settings.show_performance_stats;
  const phase = stats?.phase ?? "Connecting";

  return (
    <div ref={rootRef} className="flex h-svh flex-col bg-kumo-canvas">
      {fullscreen && toolbarHidden && (
        <div className="absolute left-1/2 top-0 z-20 -translate-x-1/2">
          <Button size="sm" onClick={() => { document.exitPointerLock?.(); setToolbarHidden(false); }}>Show toolbar</Button>
        </div>
      )}
      {!toolbarHidden && (
        <header className="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5 border-b border-kumo-line px-2 py-2 sm:h-[52px] sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-0">
          <DevIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden />
          <DeviceName id={device.id} name={device.name} />
          <Badge appearance="dot" variant={phaseVariant(phase)} className="shrink-0">{phaseLabel[phase] ?? phase}</Badge>
          {connected && (
            <Meta className="hidden md:flex">
              {stats.resolution}
              {stats.fps != null && `${stats.fps} fps`}
              {stats.latencyMs != null && `${stats.latencyMs} ms`}
            </Meta>
          )}
          <span className="flex-1" />
          <AccessPill expiresAt={expiresAt} />
          <div className="flex w-full items-center justify-end gap-1.5 sm:contents">
          {/* One group, so every button sits the same distance from the next and only the dividers add room. */}
          <div className="flex items-center gap-1">
          <MonitorPicker id={id} selected={selected} offer={virtualDisplay} reason={!connected ? "Connect to change displays." :
            stats.permissions?.displays !== true ? "Display changes are not allowed." : ""} />
          {touch && canInput && access !== "view" && <TouchKeyboard deviceId={device.id} sessionId={stats.sessionId} screen={stats.lockScreen?.id ?? stats.uacPrompt?.id} />}
          <TransferMenu deviceId={device.id} permissions={stats?.permissions} connected={connected} />
          <Participants stats={stats} />
          {/* Compact screens group secondary tools in one menu. */}
          <DropdownMenu>
            <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" aria-label="Session tools" icon={<DotsThreeIcon />} className="lg:hidden" />} />
            <DropdownMenu.Content align="end" className="w-60">
              {canSendKeys && <DropdownMenu.Sub>
                <DropdownMenu.SubTrigger icon={<KeyReturnIcon />}>Send keys</DropdownMenu.SubTrigger>
                <DropdownMenu.SubContent>
                  {keys.map(([label, combo]) => (
                    <DropdownMenu.Item key={label} onClick={() => actions.sendKeys(device.id, combo)}>
                      {label}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.SubContent>
              </DropdownMenu.Sub>}
              <MenuAction reason={locked ? undefined : lockUnavailable} icon={<MouseSimpleIcon />} selected={locked} onClick={toggleLock}>
                {locked ? "Unlock mouse" : "Lock mouse"}
              </MenuAction>
              <MenuAction reason={!stats?.audioAvailable ? "Audio is unavailable for this session." : undefined} icon={playAudio ? <SpeakerSlashIcon /> : <SpeakerHighIcon />} onClick={() => setPlayAudio(!playAudio)}>
                {playAudio ? "Mute audio" : "Play audio"}
              </MenuAction>
              <DropdownMenu.Item icon={<ChartLineIcon />} selected={statsOpen} onClick={() => actions.setSessionSetting(device.id, "show_performance_stats", !statsOpen)}>
                Statistics
              </DropdownMenu.Item>
              <MenuAction reason={!fullscreen && !document.fullscreenEnabled ? "Full screen is unavailable in this browser." : undefined} icon={fullscreen ? <ArrowsInIcon /> : <ArrowsOutIcon />} onClick={fullscreen ? exitFullscreen : enterFullscreen}>
                {fullscreen ? "Exit full screen" : "Full screen"}
              </MenuAction>
              <DropdownMenu.Separator />
              <DropdownMenu.Item icon={<CommandIcon />} onClick={() => setReferenceOpen(true)}>
                Keyboard shortcuts
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
          <div className="hidden items-center gap-1 lg:contents">
            {canSendKeys && <SendKeysMenu deviceId={device.id} />}
            <ToolButton label={locked ? "Unlock mouse" : "Lock mouse"} icon={<MouseSimpleIcon />} pressed={locked} disabled={!locked && !!lockUnavailable} reason={lockUnavailable} onClick={toggleLock} />
            <ToolButton
              disabled={!stats?.audioAvailable}
              reason="Audio is unavailable for this session."
              label={playAudio ? "Mute audio" : "Play audio"}
              icon={playAudio ? <SpeakerHighIcon /> : <SpeakerSlashIcon />}
              onClick={() => setPlayAudio(!playAudio)}
            />
            <span aria-hidden className="mx-1 h-5 w-px bg-kumo-line" />
            <ToolButton label="Statistics" icon={<ChartLineIcon />} pressed={statsOpen} onClick={() => actions.setSessionSetting(device.id, "show_performance_stats", !statsOpen)} />
            {fullscreen ? (
              <ToolButton label="Exit full screen" icon={<ArrowsInIcon />} onClick={exitFullscreen} />
            ) : (
              <ToolButton disabled={!document.fullscreenEnabled} reason="Full screen is unavailable in this browser." label="Full screen" icon={<ArrowsOutIcon />} onClick={enterFullscreen} />
            )}
            <span aria-hidden className="mx-1 h-5 w-px bg-kumo-line" />
            <ToolButton label="Keyboard shortcuts" icon={<CommandIcon />} onClick={() => setReferenceOpen(true)} />
          </div>
          <StreamControls deviceId={device.id} stats={stats} />
          </div>
          <Button variant="destructive" icon={<PowerIcon />} onClick={() => void end()} className="hidden lg:inline-flex">
            Disconnect
          </Button>
          <Tooltip content="Disconnect" side="bottom" render={<Button variant="destructive" shape="square" aria-label="Disconnect" icon={<PowerIcon />} onClick={() => void end()} className="lg:hidden" />} />
          </div>
        </header>
      )}

      <div
        ref={screenRef}
        className={cx("relative z-0 min-h-0 flex-1 overflow-hidden bg-black", locked && "cursor-none")}
        onClick={() => {
          if (fullscreen && toolbarHidden === false) setToolbarHidden(true);
        }}
        aria-label={`Remote screen of ${device.name}`}
        role="application"
      >
        {hint && (
          <div className="absolute top-14 left-1/2 z-10 -translate-x-1/2 rounded-lg bg-kumo-base px-4 py-2.5 text-base text-kumo-default shadow-lg ring ring-kumo-line" role="status">
            <div className="grid gap-2">
              <span className="font-medium">Full screen</span>
              <span className="flex items-center gap-2"><Keys keys="Ctrl+Shift+Alt+X" /> exits full screen</span>
              <span className="flex items-center gap-2">Hold <Keys keys="Esc" /> to free the mouse</span>
            </div>
          </div>
        )}
        {locked && !fullscreen && !holding && (
          <div className="absolute top-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-kumo-base px-3 py-1.5 text-sm text-kumo-default ring ring-kumo-line" role="status">
            <span className="flex items-center gap-2">Mouse locked. Press <Keys keys="Esc" /> to release it.</span>
          </div>
        )}
        {holding && (
          <div className="absolute top-14 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full bg-kumo-base px-3 py-1.5 text-sm text-kumo-default ring ring-kumo-line" role="status">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="-rotate-90">
              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="37.7" className="motion-safe:animate-[esc-hold_1s_linear_forwards]" />
            </svg>
            Keep holding Esc
          </div>
        )}

        {connected && stats.lockScreen
          ? <LockScreenView key={stats.sessionId + stats.lockScreen.id} deviceId={device.id} lock={stats.lockScreen} />
          : connected && stats.uacPrompt?.id && stats.uacPrompt.version
          ? <PermissionPrompt key={stats.sessionId + stats.uacPrompt.id} deviceId={device.id} prompt={{ kind: stats.uacPrompt.kind, id: stats.uacPrompt.id, version: stats.uacPrompt.version }} />
          : connected && stats.secureDesktop && <SecureDesktopBanner kind={stats.secureDesktop} lockNeeds={stats.lockNeeds} prompt={stats.uacPrompt?.kind} remote={stats.permissionPrompts} sessionId={stats.sessionId} canAsk={access !== "view"} />}

        {statsOpen && <StreamStatsPanel onClose={() => actions.setSessionSetting(device.id, "show_performance_stats", false)} stats={stats} />}

        <StreamStatus stats={stats} deviceId={device.id} ready={ready} onReconnect={reconnect} />
        <TransferOverlay deviceId={device.id} deviceName={device.name} />
        {/* Flex with auto margins centres an actual-size picture and still scrolls to every edge of a larger one. */}
        <div ref={streamRef} className="absolute inset-0 flex overflow-auto" />
      </div>

      <ShortcutReferenceDialog open={referenceOpen} onOpenChange={setReferenceOpen} />
    </div>
  );
}
