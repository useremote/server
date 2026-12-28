import { useEffect, useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ShieldWarningIcon } from "@phosphor-icons/react";
import { call } from "../lib/remote-backend";
import { failed } from "../lib/store";
import { BANNER_WRAP, BannerClose } from "./common";
import type { LockNeeds, SecureDesktop, UacPrompt } from "../lib/types";

/** What to do about a permission prompt, by whether it can be answered from elsewhere. */
const promptText = {
  consent: "The device's owner can approve or deny it from their notifications.",
  other: "It needs a password or can't be read. Someone in an Administrative session or at the computer has to answer it.",
  none: "Someone at the computer needs to answer the Windows permission prompt.",
  off: "Someone at the computer needs to answer the Windows permission prompt. To answer prompts from elsewhere, turn on \"Answer Windows permission prompts remotely\" in Remote Connect settings on that computer.",
};
/** What to turn on, and where, before the lock screen can be used from here. */
const lockText: Record<LockNeeds, string> = {
  update: "Someone at the computer has to unlock it. To unlock it from here next time, update Remote Connect on that computer first.",
  helper: "Someone at the computer has to unlock it. To unlock it from here next time, turn on \"Answer Windows permission prompts remotely\" and then \"Use the lock screen remotely\" in Remote Connect settings on that computer.",
  setting: "Someone at the computer has to unlock it. To unlock it from here next time, turn on \"Use the lock screen remotely\" in Remote Connect settings on that computer.",
  access: "This session can't use the lock screen. If your account has Administrative access to this computer, connect again with it to unlock it. Otherwise ask the device's owner for it.",
  control: "Only the person in control can use the lock screen, with Administrative access.",
};
const text: Record<SecureDesktop, [title: string, body: string]> = {
  uac: ["Waiting for approval", promptText.none],
  locked: ["This computer is locked", "Your mouse and keyboard are paused until someone at the computer unlocks it."],
  other: ["Windows is showing a protected screen", "Your mouse and keyboard are paused until someone at the computer closes it."],
};
/** The server keeps one request per session for this long. */
const AGAIN_MS = 120_000;

/** Why nothing answers the mouse and keyboard, and a way to ask someone to help. */
export function SecureDesktopBanner({ kind, lockNeeds, prompt, remote, sessionId, canAsk }: {
  kind: SecureDesktop; /** What the lock screen needs, or null when its picture is on the way. */ lockNeeds?: LockNeeds | null; /** The open permission prompt, when the computer lets them be answered remotely (`remote`). */ prompt?: UacPrompt["kind"]; remote?: boolean; sessionId?: string; canAsk: boolean;
}) {
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState("");
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => setAsked(false), AGAIN_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  const [title, plain] = text[kind];
  const body = kind === "locked" && lockNeeds !== undefined ? lockNeeds ? lockText[lockNeeds] : "Getting the lock screen."
    : kind !== "uac" ? plain : prompt ? promptText[prompt] : remote ? plain : promptText.off;
  // Closed until Windows shows something else.
  if (closed === title + body) return null;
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
      <Banner className={BANNER_WRAP} variant="alert" icon={<ShieldWarningIcon />} title={title} description={body}
        action={<>
          {canAsk && sessionId && <Button size="sm" loading={busy} disabled={busy || asked} onClick={() => void ask()}>{asked ? "Help requested" : "Ask for help"}</Button>}
          <BannerClose onClick={() => setClosed(title + body)} />
        </>} />
    </div>
  );
}
