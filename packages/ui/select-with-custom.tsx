import { Field } from "@cloudflare/kumo/components/field";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import type { RefObject } from "react";

const CUSTOM = "custom";

type CustomInput = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  validate?: (value: string) => string | undefined;
  placeholder?: string;
  className?: string;
} & (
  | { type: "number"; min: number; max: number; step?: number; unit: string }
  | { type: "text"; maxLength?: number }
);

type Props = {
  label: string;
  value: string;
  items: Record<string, string>;
  onValueChange: (value: string) => void;
  custom: CustomInput;
  customLabel?: string;
  disabled?: boolean;
  className?: string;
  container?: RefObject<HTMLElement | null>;
};

export function SelectWithCustom({
  label, value, items, onValueChange, custom, customLabel = "Custom", disabled, className, container,
}: Props) {
  const numeric = custom.type === "number";
  const number = Number(custom.value);
  const step = numeric ? custom.step ?? 1 : 1;
  const increments = numeric ? (number - custom.min) / step : 0;
  const numberOutsideRange = numeric && (
    custom.value.trim() === "" || !Number.isFinite(number) || number < custom.min || number > custom.max ||
    (custom.step === undefined ? !Number.isInteger(number) : Math.abs(increments - Math.round(increments)) > 1e-8)
  );
  const error = numberOutsideRange
    ? custom.step === undefined
      ? `Enter a whole number from ${custom.min} to ${custom.max}.`
      : `Enter a number from ${custom.min} to ${custom.max} in steps of ${step}.`
    : custom.validate?.(custom.value);

  return (
    <div className={`@container ${className ?? ""}`}>
      <div className={value === CUSTOM ? "grid items-start gap-2 @min-[14rem]:grid-cols-2" : undefined}>
        <Select aria-label={label} className="min-w-0 w-full" container={container} disabled={disabled}
          items={{ ...items, [CUSTOM]: customLabel }} value={value}
          onValueChange={next => { if (typeof next === "string") onValueChange(next); }} />
        {value === CUSTOM && (
          <div className="flex min-w-0 items-start gap-1.5">
            <div className="min-w-0 flex-1">
              <Field label={custom.label} hideLabel error={error ? { message: error, match: true } : undefined}>
                <Input aria-label={custom.label} aria-invalid={error ? true : undefined}
                  className={`${custom.className ?? "w-full"} aria-invalid:ring-kumo-danger!`} type={custom.type}
                  inputMode={numeric ? step === 1 ? "numeric" : "decimal" : undefined}
                  min={numeric ? custom.min : undefined} max={numeric ? custom.max : undefined} step={numeric ? step : undefined}
                  maxLength={numeric ? undefined : custom.maxLength} placeholder={custom.placeholder}
                  disabled={disabled} value={custom.value} onBlur={custom.onBlur}
                  onChange={event => custom.onChange(event.currentTarget.value)} />
              </Field>
            </div>
            {numeric && <span className="self-start py-2 text-sm text-kumo-subtle">{custom.unit}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
