// One place for every time the dashboard shows. Format, language and time zone follow the browser.
const formats = new Map<string, Intl.DateTimeFormat>();
function format(shape: "date-time" | "time" | "time-seconds" | "date" | "day") {
  let f = formats.get(shape);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, shape === "date" ? { dateStyle: "medium" }
      : shape === "day" ? { month: "short", day: "numeric" }
      : shape === "time" ? { hour: "numeric", minute: "2-digit" }
      : shape === "time-seconds" ? { hour: "numeric", minute: "2-digit", second: "2-digit" }
      : { dateStyle: "medium", timeStyle: "short" });
    formats.set(shape, f);
  }
  return f;
}

const toDate = (value: string | number | Date) => (value instanceof Date ? value : new Date(value));
const valid = (d: Date) => Number.isFinite(d.getTime());
const show = (shape: Parameters<typeof format>[0], value: string | number | Date | null | undefined) => {
  if (value === null || value === undefined || value === "") return "";
  const d = toDate(value);
  return valid(d) ? format(shape).format(d) : "";
};

/** "Dec 17, 2026, 2:05 PM" or the browser's own form of it. Empty for a value that isn't a time. */
export const formatDateTime = (value: string | number | Date | null | undefined) => show("date-time", value);
export const formatTime = (value: string | number | Date | null | undefined, seconds = false) => show(seconds ? "time-seconds" : "time", value);
export const formatDate = (value: string | number | Date | null | undefined) => show("date", value);

/**
 * When something happened, as people say it: "Just now", "5 minutes ago", "Today at 2:05 PM", "Yesterday at 9:10 AM",
 * "Dec 24 at 2:05 PM", and with the year when it was another one. `inline` is for the middle of a sentence. A time
 * still to come is shown in full.
 */
export function formatWhen(value: string | number | Date | null | undefined, now: number = Date.now(), inline = false) {
  if (value === null || value === undefined || value === "") return "";
  const d = toDate(value);
  if (!valid(d)) return "";
  const ago = now - d.getTime();
  // Clocks of two computers differ a little, so a time slightly ahead is now.
  if (ago < -60_000) return formatDateTime(d);
  const word = (s: string) => (inline ? s.toLowerCase() : s);
  if (ago < 60_000) return word("Just now");
  const minutes = Math.floor(ago / 60_000);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const today = toDate(now);
  const day = d.toDateString();
  if (day === today.toDateString()) return `${word("Today")} at ${formatTime(d)}`;
  if (day === new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toDateString()) return `${word("Yesterday")} at ${formatTime(d)}`;
  return `${d.getFullYear() === today.getFullYear() ? show("day", d) : formatDate(d)} at ${formatTime(d)}`;
}

/** "today at 2:05 PM", "tomorrow at …" or "on Dec 17, 2026 at …". */
export function formatExpiry(value: string, now: number) {
  const end = toDate(value);
  if (!valid(end)) return "";
  const today = toDate(now);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const day = end.toDateString();
  if (day === today.toDateString()) return `today at ${formatTime(end)}`;
  if (day === tomorrow.toDateString()) return `tomorrow at ${formatTime(end)}`;
  return `on ${formatDate(end)} at ${formatTime(end)}`;
}
