// Clipboard text in a session: one toolbar menu and what it opens. Files are on the device's Files tab. See lib/transfer.ts.
import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { InputArea } from "@cloudflare/kumo/components/input";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ClipboardTextIcon, CopyIcon } from "@phosphor-icons/react";
import { CLIP_MAX_BYTES, utf8Length } from "@remote/shared/transfer";
import type { StreamPermissions } from "../lib/types";
import { actions, toasts } from "../lib/store";
import { forgetCopied, readText, sendText, useTransfer } from "../lib/transfer";
import { copyText, DialogClose } from "./common";

/** The toolbar menu. Hidden when the session may not use the clipboard. */
export function TransferMenu({ deviceId, permissions, connected }: { deviceId: string; permissions?: StreamPermissions; connected: boolean }) {
  const view = useTransfer(deviceId);
  const [textOpen, setTextOpen] = useState(false);
  if (!permissions?.clipboard) return null;
  const a = view.abilities;
  return (
    <>
      <DropdownMenu>
        <Tooltip content="Clipboard" side="bottom" render={
          <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" aria-label="Clipboard" disabled={!connected} icon={<ClipboardTextIcon />} />} />
        } />
        <DropdownMenu.Content align="end" className="w-72">
          <DropdownMenu.Item icon={<ClipboardTextIcon />} disabled={!a.clipboardIn || !!view.clip} onClick={() => setTextOpen(true)}>
            Send text to the computer
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={<CopyIcon />} disabled={!a.clipboardOut || !!view.clip} onClick={async () => { if (await actions.allowed(deviceId, "clipboard", "use the clipboard")) readText(deviceId); }}>
            {view.clip === "reading" ? "Reading the clipboard" : "Get the computer's clipboard"}
          </DropdownMenu.Item>
          {!a.clipboardIn && !a.clipboardOut && <p className="px-2 py-1.5 text-sm text-kumo-subtle">The person at the computer has not turned on clipboard sharing.</p>}
        </DropdownMenu.Content>
      </DropdownMenu>
      <SendTextDialog deviceId={deviceId} open={textOpen} onOpenChange={setTextOpen} />
    </>
  );
}

function SendTextDialog({ deviceId, open, onOpenChange }: { deviceId: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  const tooLong = utf8Length(text) > CLIP_MAX_BYTES;
  const close = (o: boolean) => {
    if (!o) { setText(""); setError(undefined); }
    onOpenChange(o);
  };
  const paste = async () => {
    try {
      setText(await navigator.clipboard.readText());
      setError(undefined);
    } catch {
      setError("This browser did not allow reading the clipboard. Paste into the box instead.");
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={close}>
      <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-8">
        <div className="grid gap-1.5">
          <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Send text to the computer</Dialog.Title>
          <Dialog.Description className="text-base text-kumo-subtle">
            The text replaces what is on the computer's clipboard. Only text is sent, up to 64 KB.
          </Dialog.Description>
        </div>
        <div className="grid gap-2">
          <InputArea label="Text" value={text} onValueChange={v => { setText(v); setError(undefined); }} autoResize minRows={4} maxRows={12}
            error={tooLong ? "This text is longer than 64 KB." : error} spellCheck={false} />
          {"readText" in (navigator.clipboard ?? {}) && <div><Button variant="ghost" size="sm" icon={<ClipboardTextIcon />} onClick={paste}>Paste from this device</Button></div>}
        </div>
        <div className="flex justify-end gap-2">
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant="primary" disabled={!text || tooLong} onClick={async () => {
            if (!(await actions.allowed(deviceId, "clipboard", "use the clipboard"))) return;
            const problem = sendText(deviceId, text);
            if (problem) setError(problem);
            else close(false);
          }}>Send</Button>
        </div>
        <DialogClose />
      </Dialog>
    </Dialog.Root>
  );
}

/** The computer's clipboard text, for the person to copy. Rendered over the screen. */
export function TransferOverlay({ deviceId, deviceName }: { deviceId: string; deviceName: string }) {
  const view = useTransfer(deviceId);
  const copy = async () => {
    if (await copyText(view.copied ?? "")) {
      toasts.add({ title: "Copied to this device's clipboard", timeout: 5000 });
      forgetCopied(deviceId);
    } else {
      toasts.add({ title: "Select the text and copy it with Ctrl+C", timeout: 8000 });
    }
  };
  return (
    <>
      <Dialog.Root open={view.copied !== undefined} onOpenChange={o => { if (!o) forgetCopied(deviceId); }}>
        <Dialog size="base" className="max-h-[calc(100dvh-2rem)] overflow-y-auto grid gap-6 p-8">
          <div className="grid gap-1.5">
            <Dialog.Title className="pr-8 text-lg font-semibold [overflow-wrap:anywhere]">Clipboard of {deviceName}</Dialog.Title>
            <Dialog.Description className="text-base text-kumo-subtle">
              {view.copied ? "Copy it to this device, or close to discard it." : "The computer's clipboard has no text."}
            </Dialog.Description>
          </div>
          {!!view.copied && <InputArea label="Text" value={view.copied} readOnly autoResize minRows={4} maxRows={12} spellCheck={false} />}
          <div className="flex justify-end gap-2">
            <Button onClick={() => forgetCopied(deviceId)}>Close</Button>
            {!!view.copied && <Button variant="primary" icon={<CopyIcon />} onClick={copy}>Copy</Button>}
          </div>
          <DialogClose />
        </Dialog>
      </Dialog.Root>
    </>
  );
}
