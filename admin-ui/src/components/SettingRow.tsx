/**
 * One row of Room Settings (G22, the phone slice): a setting's label and its
 * control. The page's rows used to be hand-built side-by-side flex rows, so on
 * a phone the label and the control shared 350 px: inputs shrank to a few
 * characters, help text to one word a line, and the page scrolled sideways.
 *
 *   - `SettingSwitchRow`: a title, its help text and an on/off switch. The
 *     switch stays beside the text at every width (it is 48 px), never shrinks,
 *     and the text takes what is left and wraps.
 *   - `SettingChoiceRow`: a title, its help text and a select. Side by side
 *     from `sm` (640 px), as before; below it the text sits on top and the
 *     select takes the full width (keep its `min-w-[190px]`: from `sm` the
 *     select shares the row with the text and must not shrink past it).
 *   - `SettingFieldRow`: the 16rem monospace label and an input (plus any
 *     Show / Remove button). Side by side from `sm`; below it the label sits
 *     on top and the input takes the full width, its buttons beside it.
 *
 * From `sm` up each row draws exactly what it drew before, so the desktop page
 * is unchanged. The later admin pass (Panel, Field) replaces these.
 */
import type { ReactNode } from 'react';

interface TextProps {
  label: ReactNode;
  help?: ReactNode;
}

function RowText({ label, help }: TextProps) {
  return (
    <div className="min-w-0">
      <p className="text-sm font-medium text-primary">{label}</p>
      {help != null && help !== false && <p className="text-xs text-muted">{help}</p>}
    </div>
  );
}

/** Title, help and an on/off switch, side by side at every width. */
export function SettingSwitchRow({ label, help, className = '', children }: TextProps & {
  className?: string;
  /** The switch. */
  children: ReactNode;
}) {
  return (
    <div className={`flex items-center justify-between gap-4 ${className}`.trim()} data-setting-row="switch">
      <RowText label={label} help={help} />
      <div className="shrink-0 flex">{children}</div>
    </div>
  );
}

/** Title, help and a select: stacked on a phone, side by side from `sm`. */
export function SettingChoiceRow({ label, help, className = '', children }: TextProps & {
  className?: string;
  /** The select. Below `sm` the column stretches it to the row's full width. */
  children: ReactNode;
}) {
  return (
    <div
      className={`flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${className}`.trim()}
      data-setting-row="choice"
    >
      <RowText label={label} help={help} />
      {children}
    </div>
  );
}


/** The monospace label and an input: stacked on a phone, side by side from `sm`. */
export function SettingFieldRow({ label, htmlFor, children }: {
  label: ReactNode;
  htmlFor?: string;
  /** The input, then any buttons that belong to it (Show, Remove, Clear). */
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3" data-setting-row="field">
      <label
        htmlFor={htmlFor}
        className="sm:w-64 sm:shrink-0 text-sm font-mono text-muted flex items-center wrap-anywhere min-w-0"
      >
        {label}
      </label>
      <div className="flex items-center gap-3 min-w-0 sm:flex-1">
        {children}
      </div>
    </div>
  );
}
