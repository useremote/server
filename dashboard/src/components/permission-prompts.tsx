// Windows permission prompts of a device: the picture its owner decides on, the prompt itself in an Administrative
// session, and the code that turns this on. The server and the device check everything again (docs/uac.md in useremote/connect).
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Text } from "@cloudflare/kumo/components/text";
import { ShieldCheckIcon } from "@phosphor-icons/react";
import { backend } from "../lib/backend";
import { toasts } from "../lib/store";
import { pointerTarget, screenInput, virtualKey } from "../lib/stream";
import { touchGestures } from "../lib/touch-gestures";
import type { Device, UacPrompt } from "../lib/types";
import { DialogClose, DismissibleBanner } from "./common";

const pictureUrl = (deviceId: string, id: string, version?: number) => `/api/devices/${encodeURIComponent(deviceId)}/prompt/${id}${version ? "?v=" + version : ""}`;

/** What the owner is asked to approve, as it looks on the device. */
export function PromptPicture({ deviceId, id }: { deviceId: string; id: string }) {
  const [missing, setMissing] = useState(false);
  if (missing) return <Text variant="secondary" size="sm">The picture isn't available, so this prompt can't be approved here. Decline it, or answer it in an Administrative session.</Text>;
  return (
    <a href={pictureUrl(deviceId, id)} target="_blank" rel="noreferrer" className="mt-1 block rounded-md focus-visible:outline-2 focus-visible:outline-kumo-brand">
      <img src={pictureUrl(deviceId, id)} alt="The Windows permission prompt on the device. Opens in a new tab." className="block w-full rounded-md ring ring-kumo-line" onError={() => setMissing(true)} />
    </a>
  );
}

/** Sends the mouse and keyboard on an element to the prompt or lock screen `id` that it shows. */
export function usePromptInput(deviceId: string, id: string) {
  const screen = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = screen.current;
    if (!el) return;
    const before = document.activeElement;
    const typing = !!before?.hasAttribute("data-touch-keyboard");
    if (document.pointerLockElement) document.exitPointerLock?.();
    // A phone's keyboard stays up: what is typed there goes to the prompt too.
    if (!typing) el.focus({ preventScroll: true });
    const input = screenInput(deviceId, id), send = (line: string) => input([line]);
    const held = new Set<number>(), buttons = new Set<number>();
    const release = () => {
      for (const key of held) send("up " + key);
      for (const button of buttons) send("release " + button);
      held.clear();
      buttons.clear();
    };
    const point = (x: number, y: number) => {
      const rect = el.getBoundingClientRect();
      const [px, py] = pointerTarget(x, y, rect, rect.width, rect.height);
      send(`move ${px} ${py}`);
    };
    const wheel = (down: boolean) => send("wheel " + (down ? -120 : 120));
    const touch = touchGestures({ point, send, allowed: () => true, wheel });
    const key = (e: KeyboardEvent) => {
      if (e.keyCode < 8 || e.keyCode > 254 || e.isComposing) return;
      // The page's own ways out of full screen: Ctrl+Shift+Alt+X, and holding Esc.
      if (e.code === "KeyX" && e.ctrlKey && e.shiftKey && e.altKey && document.fullscreenElement) return;
      e.preventDefault();
      if (e.key !== "Escape") e.stopPropagation();
      if (e.repeat) return;
      const vk = virtualKey(e);
      if (e.type === "keydown") held.add(vk);
      else held.delete(vk);
      send((e.type === "keydown" ? "down " : "up ") + vk);
    };
    const down = (e: PointerEvent) => {
      e.preventDefault();
      if (!document.activeElement?.hasAttribute("data-touch-keyboard")) el.focus({ preventScroll: true });
      el.setPointerCapture(e.pointerId);
      if (e.pointerType === "touch") return touch.down(e);
      point(e.clientX, e.clientY);
      if (e.button < 0 || e.button > 4) return;
      buttons.add(e.button + 1);
      send("press " + (e.button + 1));
    };
    const move = (e: PointerEvent) => e.pointerType === "touch" ? touch.move(e) : point(e.clientX, e.clientY);
    const up = (e: PointerEvent) => {
      if (e.pointerType === "touch") return touch.up(e);
      if (buttons.delete(e.button + 1)) send("release " + (e.button + 1));
    };
    const cancel = () => { touch.cancel(); release(); };
    const scroll = (e: WheelEvent) => { e.preventDefault(); if (e.deltaY) wheel(e.deltaY > 0); };
    const menu = (e: Event) => e.preventDefault();
    const listeners: [string, (e: never) => void][] = [["keydown", key], ["keyup", key], ["pointerdown", down], ["pointermove", move], ["pointerup", up],
      ["pointercancel", cancel], ["blur", cancel], ["wheel", scroll], ["contextmenu", menu]];
    for (const [name, listener] of listeners) el.addEventListener(name, listener as EventListener, { passive: false });
    return () => {
      for (const [name, listener] of listeners) el.removeEventListener(name, listener as EventListener);
      touch.forget();
      // The device let go of everything with the prompt. The screen takes the keyboard again.
      if (!typing && (document.activeElement === el || document.activeElement === document.body)) (before as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
  }, [deviceId, id]);
  return screen;
}

/** The prompt over the picture of an Administrative session. It takes the mouse and keyboard until it is gone. */
export function PermissionPrompt({ deviceId, prompt }: { deviceId: string; prompt: Required<UacPrompt> }) {
  const screen = usePromptInput(deviceId, prompt.id);
  const [missing, setMissing] = useState(false);
  const title = useId();
  return (
    <div className="absolute inset-0 z-10 flex overflow-auto bg-black/60 p-3" onClick={e => e.stopPropagation()}>
      <section className="m-auto grid max-w-full gap-3 rounded-xl bg-kumo-base p-4 shadow-lg ring ring-kumo-line" aria-labelledby={title}>
        <div className="grid gap-0.5">
          <Text as="h2" bold id={title}>Windows permission prompt</Text>
          <Text variant="secondary">Your mouse and keyboard go to this prompt.</Text>
        </div>
        <div ref={screen} tabIndex={0} role="application" aria-label="Windows permission prompt. Keys you press go to the device."
          className="w-fit max-w-full touch-none justify-self-center outline-offset-2 focus-visible:outline-2 focus-visible:outline-kumo-brand">
          {missing && <div className="flex h-64 w-96 max-w-full items-center justify-center bg-kumo-recessed p-4"><Text variant="secondary">Getting the picture of the prompt.</Text></div>}
          <img src={pictureUrl(deviceId, prompt.id, prompt.version)} alt="" draggable={false} hidden={missing}
            className="block h-auto max-h-[calc(100dvh-14rem)] w-auto max-w-full select-none" onLoad={() => setMissing(false)} onError={() => setMissing(true)} />
        </div>
      </section>
    </div>
  );
}

/** Shown to the device's owner while the helper on it waits for its code. */
export function PermissionPromptCode({ device }: { device: Device }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const change = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    setCode("");
    setError("");
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await backend.confirmPermissionPrompts(device.id, code);
      setOpen(false);
      setCode("");
      toasts.add({ title: "Permission prompts are on", description: `You can answer them for ${device.name} from your notifications.`, timeout: 5000 });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't check the code. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <DismissibleBanner show={device.permissionPrompts === "code"} icon={<ShieldCheckIcon />} title="Finish turning on Windows permission prompts"
        description={`Enter the code shown on ${device.name}.`} action={<Button size="sm" onClick={() => change(true)}>Enter code</Button>} />
      <Dialog.Root open={open} onOpenChange={change}>
        <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 sm:p-8">
          <form className="grid gap-5" onSubmit={submit}>
            <div className="grid gap-1.5">
              <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Answer Windows permission prompts remotely</Dialog.Title>
              <Dialog.Description className="text-base text-kumo-subtle">
                Windows shows a code on {device.name} after someone turns this on there. If that wasn't you, or you can't see the code yourself, close this.
              </Dialog.Description>
            </div>
            <Input label="Code" value={code} onChange={e => setCode(e.target.value)} placeholder="XXXX XXXX XXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={40} error={error || undefined} autoFocus />
            <div className="flex justify-end gap-2">
              <Button type="button" disabled={busy} onClick={() => change(false)}>Cancel</Button>
              <Button type="submit" variant="primary" loading={busy} disabled={busy || code.replace(/[^0-9a-z]/gi, "").length !== 12}>Turn on</Button>
            </div>
          </form>
          <DialogClose disabled={busy} />
        </Dialog>
      </Dialog.Root>
    </>
  );
}
