import { useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ClockCountdownIcon } from "@phosphor-icons/react";
import { formatExpiry } from "../lib/clock";

/** "2 days", "3 hours 5 minutes", "40 minutes", "under a minute": how long is left until `iso`, or "" when it has passed. */
export function timeLeft(iso: string, now = Date.now()) {
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute";
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24, rest = minutes % 60;
  const unit = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s");
  if (days >= 2) return unit(days, "day") + (hours ? " " + unit(hours, "hour") : "");
  if (days === 1) return "1 day" + (hours ? " " + unit(hours, "hour") : "");
  if (hours) return unit(hours, "hour") + (rest ? " " + unit(rest, "minute") : "");
  return unit(rest, "minute");
}

/** "8:03:01" for under a day, "2:05:03:01" (days, hours, minutes, seconds) for longer. Empty once it has passed. */
export function clockLeft(iso: string, now = Date.now()) {
  const total = Math.floor((Date.parse(iso) - now) / 1000);
  if (!Number.isFinite(total) || total <= 0) return "";
  const days = Math.floor(total / 86400), hours = Math.floor(total / 3600) % 24, minutes = Math.floor(total / 60) % 60, seconds = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return days ? `${days}:${two(hours)}:${two(minutes)}:${two(seconds)}` : `${hours}:${two(minutes)}:${two(seconds)}`;
}

/** Re-renders every `every` ms, so a countdown stays true while the page is open. */
export function useNow(every = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(id);
  }, [every]);
  return now;
}

/**
 * A small pill for temporary access with a live countdown. Hovering shows the exact end date and time, in the person's
 * clock. Nothing is drawn for access with no end.
 */
export function AccessPill({ expiresAt }: { expiresAt?: string | null }) {
  const now = useNow(1000);
  if (!expiresAt) return null;
  const left = clockLeft(expiresAt, now);
  const hour = Date.parse(expiresAt) - now < 3_600_000;
  const exact = formatExpiry(expiresAt, now);
  return (
    <Tooltip
      content={`Expires ${exact}`}
      render={
        <span data-testid="access-pill" role="timer" tabIndex={0} aria-label={left ? `Access ends in ${left}. Expires ${exact}` : "Access has ended"} className="inline-flex shrink-0 rounded-full focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none">
          <Badge variant={hour ? "warning" : "secondary"}>
            <ClockCountdownIcon size={14} className="mr-1 inline" />
            <span className="tabular-nums">{left || "Ended"}</span>
          </Badge>
        </span>
      }
    />
  );
}

/** When an account's access ends, as a badge that counts down. Nothing is drawn for an account with no end. */
export function AccessCountdown({ expiresAt, who = "Access" }: { expiresAt?: string | null; who?: string }) {
  const now = useNow();
  if (!expiresAt) return null;
  const left = timeLeft(expiresAt, now);
  const hour = Date.parse(expiresAt) - now < 3_600_000;
  return (
    <Tooltip
      content={`Expires ${formatExpiry(expiresAt, now)}`}
      render={
        <span data-testid="access-countdown" className="inline-flex rounded-full focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none" tabIndex={0}>
          <Badge variant={hour ? "warning" : "secondary"}>
            <ClockCountdownIcon size={14} className="mr-1 inline" />
            {left ? `${who} ends in ${left}` : `${who} has ended`}
          </Badge>
        </span>
      }
    />
  );
}
