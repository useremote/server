import { useState } from "react";
import { SelectWithCustom } from "@remote/ui/select-with-custom";
import type { Field } from "../lib/settings";
import type { SettingValue } from "../lib/types";

const CUSTOM = "custom";

/**
 * A select whose last choice is Custom. Choosing it shows a number box for any whole value in range.
 * A saved value the list does not name opens as Custom. `container` keeps the menu inside a popover.
 */
export function CustomSelect({ field, value, disabled, onChange, container, className = "w-56" }: {
  field: Field; value: SettingValue; disabled?: boolean; onChange: (v: SettingValue) => void;
  container?: React.RefObject<HTMLElement | null>; className?: string;
}) {
  const range = field.custom!;
  const listed = (field.options ?? []).some(([o]) => String(o) === String(value));
  const [custom, setCustom] = useState(false);
  const showCustom = custom || !listed;
  const items = Object.fromEntries((field.options ?? []).map(([option, label]) => [String(option), label]));
  const [draft, setDraft] = useState<{ value: SettingValue; text: string }>();
  const text = draft?.value === value ? draft.text : String(value);

  return (
    <SelectWithCustom label={field.label} container={container} className={className} disabled={disabled}
      value={showCustom ? CUSTOM : String(value)} items={items}
      onValueChange={next => {
        setDraft(undefined);
        setCustom(next === CUSTOM);
        if (next !== CUSTOM) onChange(field.options?.find(([option]) => String(option) === next)?.[0] ?? Number(next));
      }}
      custom={{
        ...range, type: "number", label: `${field.label}, custom`, value: text,
        onChange: next => {
          const number = Number(next);
          const valid = next.trim() !== "" && Number.isInteger(number) && number >= range.min && number <= range.max;
          setDraft({ value: valid ? number : value, text: next });
          if (valid) onChange(number);
        },
        onBlur: () => setDraft(undefined),
      }} />
  );
}
