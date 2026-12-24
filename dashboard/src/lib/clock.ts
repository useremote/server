// One place for every time the dashboard shows. Format, language and time zone follow the browser.
const formats = new Map<string, Intl.DateTimeFormat>();
function format(shape: "date-time" | "time" | "time-seconds" | "date") {
  let f = formats.get(shape);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, shape === "date" ? { dateStyle: "medium" }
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
