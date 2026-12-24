import { useEffect, useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ShieldWarningIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import { failed } from "../lib/store";
import type { SecureDesktop, UacPrompt } from "../lib/types";

/** What to do about a permission prompt, by whether it can be answered from elsewhere. */
const promptText = {
  consent: "The device's owner can approve or deny it from their notifications.",
  other: "It needs a password or can't be read. Someone in an Administrative session or at the computer has to answer it.",
  none: "Someone at the computer needs to answer the Windows permission prompt.",
  off: "Someone at the computer needs to answer the Windows permission prompt. To answer prompts from elsewhere, turn on \"Answer Windows permission prompts remotely\" in Remote Connect settings on that computer.",
};
const text: Record<SecureDesktop, [title: string, body: string]> = {
  uac: ["Waiting for approval", promptText.none],
  locked: ["This computer is locked", "Your mouse and keyboard are paused until someone at the computer unlocks it."],
  other: ["Windows is showing a protected screen", "Your mouse and keyboard are paused until someone at the computer closes it."],
};
/** The server keeps one request per session for this long. */
const AGAIN_MS = 120_000;

/** Why nothing answers the mouse and keyboard, and a way to ask someone to help. */
export function SecureDesktopBanner({ kind, prompt, remote, sessionId, canAsk }: {
  kind: SecureDesktop; /** The open permission prompt, when the computer lets them be answered remotely (`remote`). */ prompt?: UacPrompt["kind"]; remote?: boolean; sessionId?: string; canAsk: boolean;
}) {
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => setAsked(false), AGAIN_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  const [title, plain] = text[kind];
  const body = kind !== "uac" ? plain : prompt ? promptText[prompt] : remote ? plain : promptText.off;
  const ask = async () => {
    setBusy(true);
    try {
      await call("POST", `/api/sessions/${encodeURIComponent(sessionId!)}/assistance`);
      setAsked(true);
    } catch (e) {
      failed("Couldn't ask for help", e);
    }
    setBusy(false);
  };
  return (
    <div className="absolute inset-x-3 top-3 z-10 mx-auto max-w-xl rounded-lg bg-kumo-base shadow-lg" role="status">
      <Banner variant="alert" icon={<ShieldWarningIcon />} title={title} description={body}
        action={canAsk && sessionId ? <Button size="sm" loading={busy} disabled={busy || asked} onClick={() => void ask()}>{asked ? "Help requested" : "Ask for help"}</Button> : undefined} />
    </div>
  );
}
