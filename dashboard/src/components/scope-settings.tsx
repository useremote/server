import { SelectWithCustom } from "@remote/ui/select-with-custom";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { InputGroup } from "@cloudflare/kumo/components/input-group";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react";
import { SIZE_MAX, SIZE_MIN, UNIT_SECONDS, differingKeys, fieldKeys, isActive, sectionsOf, shown, type Field, type TimeUnit } from "../lib/settings";
import type { EncoderGpu, SettingValue } from "../lib/types";
import { CustomSelect } from "./custom-select";
import { ConfirmDialog, SettingRow, SettingsSection } from "./common";

type Set = (entries: Record<string, SettingValue>) => void;

/** A control with its error message under it, right aligned like the control. */
function Validated({ error, children }: { error?: string; children: ReactNode }) {
  return (
    <div className="grid justify-items-end gap-1">
      {children}
      {error && <span role="alert" className="max-w-64 text-right text-sm text-kumo-danger">{error}</span>}
    </div>
  );
}

/** A number box with its unit inside it. Keeps what is typed until it is valid, and returns to the saved value on blur. */
function UnitNumber({ label, value, unit, min, max, step = 1, disabled, className = "w-32", placeholder, allowEmpty, onValid, onError }: {
  label: string; value: string; unit?: string; min: number; max: number; step?: number; disabled?: boolean; className?: string;
  placeholder?: string; allowEmpty?: boolean; onValid: (n: number | undefined) => void; onError: (message: string | undefined) => void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const whole = step >= 1;
  const check = (next: string) => {
    if (next.trim() === "") return allowEmpty ? undefined : `Enter ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`;
    const n = Number(next);
    const steps = (n - min) / step;
    return Number.isFinite(n) && n >= min && n <= max && Math.abs(steps - Math.round(steps)) < 1e-7 ? undefined
      : `Enter ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`;
  };
  const bad = !!check(text);
  return (
    <InputGroup className={className} disabled={disabled}>
      <InputGroup.Input aria-label={label} type="number" inputMode={whole ? "numeric" : "decimal"} min={min} max={max} step={step}
        placeholder={placeholder} value={text} aria-invalid={bad || undefined}
        onChange={e => {
          const next = e.currentTarget.value;
          setText(next);
          const problem = check(next);
          onError(problem);
          if (!problem) onValid(next.trim() === "" ? undefined : Number(next));
        }}
        onBlur={() => { if (bad) { setText(value); onError(undefined); } }} />
      {unit && <InputGroup.Addon align="end">{unit}</InputGroup.Addon>}
    </InputGroup>
  );
}

function NumberControl({ field, value, disabled, onChange }: { field: Field; value: number; disabled: boolean; onChange: (v: number) => void }) {
  const scale = field.scale ?? 1;
  const [error, setError] = useState<string>();
  return (
    <Validated error={error}>
      <UnitNumber label={field.label} value={String(+(value / scale).toFixed(2))} unit={field.unit} min={field.min ?? 0} max={field.max ?? 16384}
        step={field.step} disabled={disabled} onError={setError} onValid={n => n !== undefined && onChange(Math.round(n * scale * 1000) / 1000)} />
    </Validated>
  );
}

const unitNames: Record<TimeUnit, [one: string, many: string]> = { s: ["second", "seconds"], min: ["minute", "minutes"], h: ["hour", "hours"] };
const spell = (seconds: number) => {
  const unit = (["h", "min", "s"] as TimeUnit[]).find(u => seconds % UNIT_SECONDS[u] === 0)!;
  const n = seconds / UNIT_SECONDS[unit];
  return `${n} ${unitNames[unit][n === 1 ? 0 : 1]}`;
};

/**
 * A duration stored as a whole number of `field.unit`, typed in any of `field.units`. `field.off` adds an option such
 * as Never that hides the number. Choosing a unit again after Never starts from `fallback`.
 */
function DurationControl({ field, value, fallback, disabled, onChange }: { field: Field; value: number; fallback: number; disabled: boolean; onChange: (v: number) => void }) {
  const base = UNIT_SECONDS[field.unit as TimeUnit];
  const units = field.units ?? [field.unit as TimeUnit];
  const seconds = value * base;
  const fits = (u: TimeUnit) => seconds % UNIT_SECONDS[u] === 0 && seconds / UNIT_SECONDS[u] >= 1;
  const natural = [...units].reverse().find(fits) ?? units[0]!;
  const [unit, setUnit] = useState<TimeUnit>(natural);
  const [error, setError] = useState<string>();
  // A value set from outside (reset, discard) is shown in its own best unit.
  useEffect(() => { if (!fits(unit)) setUnit(natural); }, [value]);
  const isOff = !!field.off && value === field.off.value;
  const factor = UNIT_SECONDS[unit] / base;
  const min = field.min ?? 0, max = field.max ?? 16384;
  const shownNumber = +(value / factor).toFixed(3);
  const items: Record<string, string> = Object.fromEntries(units.map(u => [u, unitNames[u][u === unit && shownNumber === 1 ? 0 : 1]]));
  if (field.off) items.off = field.off.label;
  return (
    <Validated error={error}>
      <div className="flex items-center gap-2">
        {!isOff && (
          <UnitNumber label={field.label} className="w-[100px]" value={String(shownNumber)} disabled={disabled}
            min={Math.max(1, Math.ceil(min / factor))} max={Math.floor(max / factor)} onError={setError}
            onValid={n => {
              if (n === undefined) return;
              const next = n * factor;
              if (next < min || next > max) setError(`Enter ${spell(min * base)} to ${spell(max * base)}.`);
              else onChange(next);
            }} />
        )}
        <Select aria-label={`${field.label}, unit`} className={isOff ? "w-56" : "w-[116px]"} disabled={disabled} value={isOff ? "off" : unit} items={items}
          onValueChange={next => {
            setError(undefined);
            if (next === "off") return field.off && onChange(field.off.value);
            const u = next as TimeUnit;
            setUnit(u);
            const f = UNIT_SECONDS[u] / base;
            // Keep the time the same where the new unit can say it; otherwise round into range.
            const from = isOff ? fallback : value;
            const n = Math.min(Math.floor(max / f), Math.max(Math.ceil(min / f), Math.round(from / f) || 1));
            onChange(n * f);
          }} />
      </div>
    </Validated>
  );
}

/** Width and height side by side. An empty box means no limit on that side when `allowEmpty` is set. */
function SizeInputs({ label, width, height, min, max, disabled, allowEmpty, onChange }: {
  label: string; width: number; height: number; min: number; max: number; disabled: boolean; allowEmpty?: boolean;
  onChange: (size: { width?: number; height?: number }) => void;
}) {
  const [errors, setErrors] = useState<{ width?: string; height?: string }>({});
  const text = (n: number) => (allowEmpty && n === 0 ? "" : String(n));
  return (
    <Validated error={errors.width ?? errors.height}>
      <div className="flex items-center gap-1.5">
        <UnitNumber label={`${label}, width`} className="w-24" value={text(width)} min={min} max={max} disabled={disabled} placeholder={allowEmpty ? "Any" : "Width"}
          allowEmpty={allowEmpty} onError={e => setErrors(x => ({ ...x, width: e }))} onValid={n => onChange({ width: n ?? 0 })} />
        <span aria-hidden className="text-kumo-subtle">×</span>
        <UnitNumber label={`${label}, height`} className="w-24" value={text(height)} min={min} max={max} disabled={disabled} placeholder={allowEmpty ? "Any" : "Height"}
          allowEmpty={allowEmpty} onError={e => setErrors(x => ({ ...x, height: e }))} onValid={n => onChange({ height: n ?? 0 })} />
        <span className="text-sm text-kumo-subtle">px</span>
      </div>
    </Validated>
  );
}

const LIMIT_SIZES = ["1280x720", "1920x1080", "2560x1440", "3840x2160"];

/** The owner's largest stream size: "0x0" is Unlimited, "1920x0" limits the width only. */
function SizeLimitControl({ field, value, disabled, onChange }: { field: Field; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const [w = 0, h = 0] = /^\d{1,4}(x\d{1,4})?$/i.test(value.trim()) ? value.trim().toLowerCase().split("x").map(Number) : [0, 0];
  const unlimited = w === 0 && h === 0;
  const listed = LIMIT_SIZES.includes(`${w}x${h}`);
  const [custom, setCustom] = useState(!unlimited && !listed);
  const mode = unlimited && !custom ? "0x0" : listed && !custom ? `${w}x${h}` : "custom";
  const items = { "0x0": "Unlimited", ...Object.fromEntries(LIMIT_SIZES.map(s => [s, s.replace("x", " × ")])), custom: "Custom" };
  return (
    <div className="flex flex-wrap items-start justify-end gap-2">
      <Select aria-label={field.label} className="w-56 max-sm:w-40" disabled={disabled} value={mode} items={items}
        onValueChange={next => {
          setCustom(next === "custom");
          if (next === "custom") { if (unlimited) onChange("1920x1080"); }
          else onChange(String(next));
        }} />
      {mode === "custom" && (
        <SizeInputs label={field.label} width={w} height={h} min={320} max={8192} disabled={disabled} allowEmpty
          onChange={s => onChange(`${s.width ?? w}x${s.height ?? h}`)} />
      )}
    </div>
  );
}

function Control({ field, value, values, defaults, disabled, set, gpus }: {
  field: Field; value: SettingValue; values: Record<string, SettingValue>; defaults?: Record<string, SettingValue>; disabled: boolean;
  set: Set; gpus?: EncoderGpu[];
}) {
  const onChange = (v: SettingValue) => set({ [field.key]: v });
  if (field.key === "encoder_gpu") {
    // The computer's own GPU list, as its engine reports it. Same-named cards get their rank. A saved choice the
    // computer no longer lists stays visible, so the owner can see why Automatic is used.
    const label = (g: { name: string; number: number }) => gpus && gpus.filter(o => o.name === g.name).length > 1 ? `${g.name} (${g.number})` : g.name;
    const items: Record<string, string> = { auto: "Automatic" };
    for (const g of gpus ?? []) items[`${g.number}:${g.name}`] = `${label(g)}, ${g.codecs.map(c => c.toUpperCase()).join(", ")}`;
    const current = String(value);
    if (!(current in items)) items[current] = `${current.replace(/^\d+:/, "")} (not found, Automatic is used)`;
    return <Select aria-label={field.label} className="w-56 max-sm:w-40" disabled={disabled} value={current} items={items} onValueChange={v => onChange(String(v))} />;
  }
  if (field.ui === "duration")
    return <DurationControl field={field} value={value as number} fallback={Number(defaults?.[field.key]) || (field.min ?? 1)} disabled={disabled} onChange={onChange} />;
  if (field.ui === "size-limit") return <SizeLimitControl field={field} value={String(value)} disabled={disabled} onChange={onChange} />;
  if (field.ui === "resolution") {
    // A size saved by an older version, or set by adaptation, stays visible.
    const options = field.options?.some(([o]) => o === value) ? field.options : [...(field.options ?? []), [String(value), "Older setting"] as [string, string]];
    const current = String(value);
    return (
      <div className="flex flex-wrap items-start justify-end gap-2">
        <Select aria-label={field.label} className="w-56 max-sm:w-40" disabled={disabled} value={current} items={Object.fromEntries(options.map(([o, l]) => [String(o), l]))}
          onValueChange={v => onChange(String(v))} />
        {value === "custom" && (
          <SizeInputs label={field.label} width={Number(values.stream_custom_width)} height={Number(values.stream_custom_height)} min={SIZE_MIN} max={SIZE_MAX} disabled={disabled}
            onChange={s => set({ ...(s.width !== undefined && { stream_custom_width: s.width }), ...(s.height !== undefined && { stream_custom_height: s.height }) })} />
        )}
      </div>
    );
  }
  if (field.ui === "bitrate") {
    const auto = values.stream_bitrate_auto !== false;
    const mbps = String(Math.round(Number(value) / 1000));
    return (
      <SelectWithCustom label={field.label} className="w-56 max-sm:w-40" value={auto ? "auto" : "custom"} disabled={disabled} items={{ auto: "Automatic" }}
        onValueChange={next => set({ stream_bitrate_auto: next !== "custom" })}
        custom={{
          type: "number", label: `${field.label}, custom`, value: mbps, min: field.min ?? 1, max: field.max ?? 150, unit: field.unit ?? "Mbps",
          onChange: next => {
            const n = Number(next);
            if (next.trim() !== "" && Number.isInteger(n) && n >= (field.min ?? 1) && n <= (field.max ?? 150)) set({ [field.key]: n * 1000 });
          },
        }} />
    );
  }
  if (field.key === "audio_source") {
    const source = String(value);
    const app = source.startsWith("app:");
    return (
      <SelectWithCustom label="Stream sound from" className="w-56 max-sm:w-40" value={app ? "custom" : source} disabled={disabled}
        items={{ all: "Everything", focused: "The app in focus" }} customLabel="One app"
        onValueChange={next => onChange(next === "custom" ? "app:" : next)}
        custom={{
          type: "text", label: "Executable name", placeholder: "music.exe", value: source.slice(4), maxLength: 100,
          validate: name => /^[a-z0-9_.-]{1,96}\.exe$/i.test(name) ? undefined : "Enter a file name ending in .exe, such as music.exe.",
          onChange: name => onChange("app:" + name),
        }} />
    );
  }
  if (field.control === "switch") return <Switch aria-label={field.label} checked={value as boolean} disabled={disabled} onCheckedChange={onChange} />;
  if (field.control === "select" && field.custom) return <CustomSelect field={field} value={value} disabled={disabled} onChange={onChange} />;
  if (field.control === "select") {
    // A saved value the list no longer shows stays visible.
    const options = field.options?.some(([o]) => String(o) === String(value)) ? field.options : [...(field.options ?? []), [String(value), "Older setting"] as [string, string]];
    return (
      <Select
        aria-label={field.label}
        className="w-56 max-sm:w-40"
        disabled={disabled}
        value={String(value)}
        onValueChange={(v) => onChange(options.find(([o]) => String(o) === v)?.[0] ?? (v as string))}
        items={Object.fromEntries(options.map(([o, label]) => [String(o), label]))}
      />
    );
  }
  if (field.control === "number") return <NumberControl field={field} value={value as number} disabled={disabled} onChange={onChange} />;
  return <Input aria-label={field.label} className="w-56 max-sm:w-40" placeholder={field.placeholder} maxLength={field.maxLength} disabled={disabled} value={value as string} onChange={(e) => onChange(e.currentTarget.value)} />;
}

/** Shown only while the field differs from its default. Controls are right aligned, so they don't move when it appears. */
function FieldReset({ label, disabled, onReset }: { label: string; disabled: boolean; onReset: () => void }) {
  return (
    <Tooltip
      content="Reset to default"
      render={
        <Button
          variant="ghost"
          size="sm"
          shape="square"
          aria-label={`Reset ${label} to default`}
          icon={<ArrowCounterClockwiseIcon />}
          disabled={disabled}
          onClick={onReset}
        />
      }
    />
  );
}

/** A section whose reset goes somewhere other than the defaults, such as back to Automatic. */
export interface SectionReset {
  label: string;
  /** The confirmation's description. */
  description: string;
  entries: Record<string, SettingValue>;
}

/**
 * Every control of one scope, one section after another. `values` is the flat object of the scope. `onChange` receives
 * one key at a time; a control that sets several keys calls it once per key, so callers update their state with a
 * function of the previous state.
 */
export function ScopeSettings({ fields, values, onChange, defaults, onResetMany, gpus, disabledReasons, tips, sectionResets, extraRows }: {
  /** Additional controls in the same section, outside the editable draft. */
  extraRows?: Record<string, ReactNode>;
  /** Sections whose reset button does something else than return to the defaults. */ sectionResets?: Record<string, SectionReset>;
  disabledReasons?: Record<string, string | undefined>;
  gpus?: EncoderGpu[]; fields: Field[]; values: Record<string, SettingValue>; onChange: (key: string, value: SettingValue) => void;
  defaults?: Record<string, SettingValue>; onResetMany?: (entries: Record<string, SettingValue>) => void;
  /** What waits behind the info button of a section's title. */ tips?: Record<string, string>;
}) {
  const [resetting, setResetting] = useState<{ title: string; entries: Record<string, SettingValue>; custom?: SectionReset }>();
  const sections = sectionsOf(shown(fields));
  const set: Set = entries => { for (const [k, v] of Object.entries(entries)) onChange(k, v); };

  return (
    <>
      <div className="grid gap-6">
        {sections.map((s) => {
          // A control another setting switches off is left out until that setting needs it.
          const live = s.fields.filter(f => isActive(f, values));
          const keys = !defaults ? [] : differingKeys(live.filter(f => !disabledReasons?.[f.key]), values, defaults);
          const custom = sectionResets?.[s.title];
          const customOff = !custom || Object.entries(custom.entries).every(([k, v]) => values[k] === v);
          return (
            <SettingsSection key={s.title} title={s.title} tip={tips?.[s.title]}
              // Only while there is something to reset.
              action={custom && onResetMany ? !customOff && (
                <Button variant="ghost" size="sm" onClick={() => setResetting({ title: s.title, entries: custom.entries, custom })}>
                  {custom.label}
                </Button>
              ) : defaults && onResetMany && live.length > 1 && keys.length > 0 ? (
                <Button variant="ghost" size="sm" aria-label={`Reset ${s.title} section to defaults`}
                  onClick={() => setResetting({ title: s.title, entries: Object.fromEntries(keys.map(k => [k, defaults[k]])) })}>
                  Reset section
                </Button>
              ) : undefined}>
              {live.map((f) => {
                const reason = disabledReasons?.[f.key];
                const own = defaults ? fieldKeys(f).filter(k => Object.hasOwn(defaults, k)) : [];
                const differs = own.some(k => values[k] !== defaults![k]);
                return (
                  <SettingRow key={f.key} label={f.label} help={f.help} tip={reason ?? f.tip}>
                    {/* The reset stays beside the control's first line, also when a custom value goes below it. */}
                    <div className="flex max-w-full items-start justify-end gap-2">
                      {defaults && differs && <span className="flex min-h-9 shrink-0 items-center"><FieldReset label={f.label} disabled={!!reason}
                        onReset={() => {
                          const entries = Object.fromEntries(own.map(k => [k, defaults[k]]));
                          if (onResetMany) onResetMany(entries);
                          else set(entries);
                        }} /></span>}
                      <Control field={f} value={values[f.key]} values={values} defaults={defaults} gpus={gpus} disabled={!!reason} set={set} />
                    </div>
                  </SettingRow>
                );
              })}
              {extraRows?.[s.title]}
            </SettingsSection>
          );
        })}
      </div>
      <ConfirmDialog
        open={!!resetting}
        onOpenChange={o => !o && setResetting(undefined)}
        title={resetting?.custom ? `${resetting.custom.label}?` : `Reset ${resetting?.title.toLowerCase() ?? ""} settings?`}
        description={resetting?.custom?.description ?? "Each setting in this section goes back to its default."}
        confirm="Reset"
        tone="primary"
        onConfirm={() => resetting && onResetMany?.(resetting.entries)}
      />
    </>
  );
}
