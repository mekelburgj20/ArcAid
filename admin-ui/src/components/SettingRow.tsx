/**
 * One on/off setting (G22): a title, its help text and a `Switch`.
 *
 * The switch stays beside the text at every width (it is 48 px) and never
 * shrinks; the text takes what is left and wraps. Every other kind of setting
 * is a `parts/Field` (label on top, hint under it).
 */
import type { ReactNode } from 'react';

export function SettingSwitchRow({ label, help, className = '', testId, children }: {
  label: ReactNode;
  help?: ReactNode;
  className?: string;
  testId?: string;
  /** The switch. */
  children: ReactNode;
}) {
  return (
    <div className={`flex items-center justify-between gap-4 ${className}`.trim()} data-setting-row="switch" data-testid={testId}>
      <div className="min-w-0">
        <p className="text-sm font-semibold text-primary">{label}</p>
        {help != null && help !== false && <p className="mt-0.5 text-[13px] leading-snug text-muted">{help}</p>}
      </div>
      <div className="shrink-0 flex">{children}</div>
    </div>
  );
}
