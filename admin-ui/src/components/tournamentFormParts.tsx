import type { ReactNode } from 'react';
import { InfoTip } from './Tooltip';
import { SettingSwitchRow } from './SettingRow';
import Switch from './parts/Switch';

/**
 * The pieces the tournament form is built from (G22), on top of the shared
 * parts. The form sits inside a panel (create) or a pop-up (edit), so a section
 * is a heading and a line, never another bordered box.
 */

export function FormSection({ title, help, testId, children }: {
  title: string;
  help?: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-7 border-t border-border/60 pt-6" data-testid={testId}>
      <h4 className="mb-4 font-display text-sm font-bold uppercase tracking-wider text-primary">
        {title}{help && <InfoTip text={help} />}
      </h4>
      <div className="space-y-5">{children}</div>
    </section>
  );
}

/** Settings that belong to the switch above them. */
export function FormInset({ testId, children }: { testId?: string; children: ReactNode }) {
  return <div className="space-y-5 rounded bg-raised/60 p-4" data-testid={testId}>{children}</div>;
}

/** An on/off setting: its name, help and a switch. */
export function FormSwitch({ label, tip, help, checked, disabled, onChange, testId }: {
  label: string;
  tip?: string;
  help?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  testId?: string;
}) {
  return (
    <SettingSwitchRow label={<>{label}{tip && <InfoTip text={tip} />}</>} help={help} testId={testId}>
      <Switch label={label} checked={checked} disabled={disabled} onChange={onChange} />
    </SettingSwitchRow>
  );
}

/** One choice out of two or three, all in view. */
export function Segments<T extends string>({ label, options, value, onChange, lockOthers = false }: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
  /** The current choice is fixed: the others show but cannot be pressed. */
  lockOthers?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex max-w-full overflow-hidden rounded border border-border">
      {options.map(o => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          disabled={lockOthers && value !== o.value}
          aria-pressed={value === o.value}
          className={`part-focus min-h-11 px-4 py-2 text-sm font-semibold transition-colors ${
            value === o.value ? 'bg-lead/10 ink-lead' : 'bg-raised text-muted'
          } ${lockOthers && value !== o.value ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:text-primary'}`}
        >{o.label}</button>
      ))}
    </div>
  );
}

/** A label over a control that is not a `Field` (a stepper), in the same dress. */
export function Labelled({ label, tip, hint, children }: { label: string; tip?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="part-field">
      <span className="part-field__label">{label}{tip && <InfoTip text={tip} />}</span>
      {children}
      {hint && <p className="part-field__hint">{hint}</p>}
    </div>
  );
}

/** What is wrong with a section, as a list. */
export function FormErrors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return (
    <ul className="m-0 list-none space-y-0.5 p-0 text-[13px] ink-danger" role="alert">
      {errors.map(e => <li key={e}>{e}</li>)}
    </ul>
  );
}
