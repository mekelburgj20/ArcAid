import type { LucideIcon } from 'lucide-react';

/**
 * One group of the Global pages' filter chips (`gs-chip`), one of them pressed:
 * who, when (`BoardViewControls`) and the type of table on the Standings (B32.2).
 */
export default function BoardChips<T extends string>({ label, icon: Icon, choices, value, onChoose }: {
  label: string;
  icon: LucideIcon;
  choices: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChoose: (value: T) => void;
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
    </div>
  );
}
