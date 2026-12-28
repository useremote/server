import { useState } from "react";
import { SelectWithCustom } from "@remote/ui/select-with-custom";
import type { Field } from "../lib/settings";
import type { SettingValue } from "../lib/types";

const CUSTOM = "custom";

/**
 * A select whose last choice is Custom. Choosing it shows a number box for any whole value in range.
 * A saved value the list does not name opens as Custom. `container` keeps the menu inside a popover.
 */
export function CustomSelect({ field, value, disabled, onChange, container, className }: {
  field: Field; value: SettingValue; disabled?: boolean; onChange: (v: SettingValue) => void;
  container?: React.RefObject<HTMLElement | null>; className?: string;
}) {
  const range = field.custom!;
  const listed = (field.options ?? []).some(([o]) => String(o) === String(value));
  // Keep Custom while typing a listed rate, but follow a reset from outside this control.
  const [customFor, setCustomFor] = useState<SettingValue>();
  const showCustom = customFor === value || !listed;
  const items = Object.fromEntries((field.options ?? []).map(([option, label]) => [String(option), label]));
  const [draft, setDraft] = useState<{ value: SettingValue; text: string }>();
  const text = draft?.value === value ? draft.text : String(value);

  return (
    <SelectWithCustom label={field.label} container={container} className={className ?? "w-56 max-sm:w-40"} disabled={disabled}
      value={showCustom ? CUSTOM : String(value)} items={items}
      onValueChange={next => {
        setDraft(undefined);
        setCustomFor(next === CUSTOM ? value : undefined);
        if (next !== CUSTOM) onChange(field.options?.find(([option]) => String(option) === next)?.[0] ?? Number(next));
      }}
      custom={{
        ...range, type: "number", label: `${field.label}, custom`, value: text,
        onChange: next => {
          const number = Number(next);
          const valid = next.trim() !== "" && Number.isInteger(number) && number >= range.min && number <= range.max;
          setDraft({ value: valid ? number : value, text: next });
          if (valid) {
            setCustomFor(number);
            onChange(number);
          }
        },
        onBlur: () => setDraft(undefined),
      }} />
  );
}
