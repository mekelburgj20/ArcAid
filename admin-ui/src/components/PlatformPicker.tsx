import { X } from 'lucide-react';
import { Select } from './parts/Field';
import { CANONICAL_ENGINES, getEngineDisplay } from '../lib/scoreProvenance';
import { modeForCatalogueType, type CatalogueType } from '../lib/catalogueType';

/**
 * C20.1 - picks a catalogue game's platforms from the ones Arcaid knows, so a
 * typed "MAME" can no longer be stored as a platform nothing recognises. The
 * list is the shared `Select`; each chosen platform is a chip that removes
 * itself. The game's own kind comes first, the other kind stays reachable (an
 * arcade game on an AtGames cabinet).
 */
export default function PlatformPicker({ id, label = 'Platforms', type, value, onChange, hint, error, required = false }: {
  id: string;
  label?: string;
  type: CatalogueType;
  /** Engine ids (`CANONICAL_ENGINES`). */
  value: string[];
  onChange: (next: string[]) => void;
  hint?: string;
  error?: string;
  /** At least one platform is needed (the caller checks); drops "(optional)". */
  required?: boolean;
}) {
  const left = Object.values(CANONICAL_ENGINES).filter(e => !value.includes(e.id));
  const video = { label: 'Video games', items: left.filter(e => e.category === 'video') };
  const pinball = { label: 'Pinball', items: left.filter(e => e.category !== 'video') };
  const groups = modeForCatalogueType(type) === 'videogame' ? [video, pinball] : [pinball, video];
  return (
    <div className="min-w-0">
      <Select
        id={id}
        label={label}
        optional={!required}
        hint={hint}
        error={error}
        value=""
        onChange={e => { if (e.target.value) onChange([...value, e.target.value]); }}
      >
        <option value="">{value.length > 0 ? 'Add another platform' : 'Choose a platform'}</option>
        {groups.map(g => (
          <optgroup key={g.label} label={g.label}>
            {g.items.map(e => <option key={e.id} value={e.id}>{e.displayName}</option>)}
          </optgroup>
        ))}
      </Select>
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5 mt-2" aria-label="Chosen platforms">
          {value.map(p => (
            <li key={p}>
              <button
                type="button"
                onClick={() => onChange(value.filter(x => x !== p))}
                aria-label={`Remove ${getEngineDisplay(p)}`}
                className="part-focus inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan text-xs transition-colors cursor-pointer hover:border-neon-cyan"
              >
                {getEngineDisplay(p)}
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
