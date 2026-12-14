import { ChevronDown, type LucideIcon } from 'lucide-react';

/** A last chip that opens a list too long for the row; `on` while the choice came from there, and it then names it. */
export interface MoreChip { text: string; label: string; on: boolean; onPress: () => void }

/**
 * One group of the Global pages' filter chips (`gs-chip`), one of them pressed:
 * who, when (`BoardViewControls`) and the type of table on the Standings (B32.2).
 */
export default function BoardChips<T extends string>({ label, icon: Icon, choices, value, onChoose, more }: {
  label: string;
  icon: LucideIcon;
  choices: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChoose: (value: T) => void;
  more?: MoreChip;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
      <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
      {choices.map(([id, text]) => (
        <button
          key={id}
          type="button"
          onClick={() => onChoose(id)}
          aria-pressed={id === value}
          className="gs-chip part-focus inline-flex items-center"
        >
          {text}
        </button>
      ))}
      {more && (
        <button
          type="button"
          onClick={more.onPress}
          aria-pressed={more.on}
          aria-haspopup="dialog"
          aria-label={more.label}
          className="gs-chip part-focus inline-flex items-center text-left"
        >
          {more.text}
          <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
        </button>
      )}
    </div>
  );
}
