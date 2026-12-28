import { useEffect, useRef, useState } from "react";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";

/** The longest an end date can be from now: a year, in minutes. The server checks the same limit. */
export const MAX_END_MINUTES = 525_600;
const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type Unit = keyof typeof UNITS;
const unitLabels: Record<Unit, string> = { minutes: "Minutes", hours: "Hours", days: "Days" };
// Keys are not plain numbers, which an object would sort ahead of "No end".
const presets: Record<string, string> = { none: "No end", m60: "In 1 hour", m480: "In 8 hours", m1440: "In 1 day", m10080: "In 7 days", m43200: "In 30 days" };
const CUSTOM = "custom";

/** What a chosen end means: a number of minutes from now, no end at all, or why the input can't be used yet. */
export type EndChoice = { touched: boolean; minutes: number | null; error: string };

/** The remaining time as a whole amount in the largest unit that divides it, so an existing end shows as it was set. */
function split(expiresAt: string | null | undefined): { amount: string; unit: Unit } {
  const left = expiresAt ? Math.max(1, Math.ceil((Date.parse(expiresAt) - Date.now()) / 60_000)) : 60;
  if (left >= UNITS.days && left % UNITS.days === 0) return { amount: String(left / UNITS.days), unit: "days" };
  if (left >= UNITS.hours && left % UNITS.hours === 0) return { amount: String(left / UNITS.hours), unit: "hours" };
  return { amount: String(left), unit: "minutes" };
}

/**
 * "Access ends": no end, a preset, or Custom, which shows an amount and a unit to the right of the choice. There is no
 * "keep" option: the field starts as the account is now (no end, or Custom with the time it has left) and only counts as
 * a change once it is touched. Reports the choice upward; the dialog sends nothing for an untouched field. An invitation counts whole hours from its approval, so it leaves out minutes (`hourly`).
 */
export function AccessEnd({ expiresAt, disabled, hourly, onChange }: { expiresAt?: string | null; disabled?: boolean; hourly?: boolean; onChange: (choice: EndChoice) => void }) {
  const [choice, setChoice] = useState(expiresAt ? CUSTOM : "none");
  const [{ amount, unit }, setCustom] = useState(() => split(expiresAt));
  const [touched, setTouched] = useState(false);
  const report = useRef(onChange);
  report.current = onChange;

  const number = Number(amount);
  const minutes = choice === "none" ? null : choice === CUSTOM ? number * UNITS[unit] : Number(choice.slice(1));
  const error = choice !== CUSTOM ? ""
    : amount.trim() === "" || !Number.isInteger(number) || number < 1 ? "Enter a whole number, 1 or more."
    : minutes! > MAX_END_MINUTES ? "Access can end at most a year from now." : "";

  useEffect(() => { report.current({ touched, minutes: error ? null : minutes, error }); }, [touched, minutes, error]);

  const touch = () => setTouched(true);
  return (
    <div className={choice === CUSTOM ? "grid grid-cols-2 items-start gap-2" : "grid gap-2"}>
      <Select label="Access ends" className="min-w-0 w-full" disabled={disabled} items={{ ...presets, [CUSTOM]: "Custom" }} value={choice}
        onValueChange={value => { if (typeof value === "string") { setChoice(value); touch(); } }} />
      {choice === CUSTOM && (
        <div className="flex min-w-0 items-start gap-1.5 self-end">
          <Input aria-label="Amount of time until access ends" data-testid="end-amount" type="number" inputMode="numeric" min={1} step={1}
            aria-invalid={error ? true : undefined} className="min-w-0 flex-1 aria-invalid:ring-kumo-danger!" disabled={disabled} value={amount}
            onChange={event => { setCustom(c => ({ ...c, amount: event.currentTarget.value })); touch(); }} />
          <Select aria-label="Unit of time" data-testid="end-unit" className="w-28 shrink-0" disabled={disabled} items={hourly ? { hours: unitLabels.hours, days: unitLabels.days } : unitLabels} value={unit}
            onValueChange={value => { if (value === "minutes" || value === "hours" || value === "days") { setCustom(c => ({ ...c, unit: value })); touch(); } }} />
        </div>
      )}
      {error && <span role="alert" className="col-span-2 text-sm text-kumo-danger">{error}</span>}
    </div>
  );
}
