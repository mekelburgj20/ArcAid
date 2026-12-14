import { useState } from 'react';
import { Dialog } from '../parts/Dialog';
import Button from '../parts/Button';
import { updatedLabel, versionLabel, type VpsTable } from './gameInfo';

/**
 * A51.4: the table chooser. When a game has two or more VPS tables, Pick opens
 * this instead of going straight to the pick: one card per table (picture,
 * authors, version, format, features, last update, download page), plus "Any
 * of these is fine". It picks for the Picks page's selected tournament only
 * and its confirm button names it ("Queue v1.8 for Tuesday VPX Rotation"; on
 * the viewer's turn, "Start v1.8"). A bottom sheet on a phone.
 */
export default function TableChooser({
  gameName,
  subLine,
  tables,
  initialTableId,
  tournament,
  turn,
  waits = false,
  onConfirm,
  onClose,
}: {
  gameName: string;
  /** "Williams · 1984 · Solid state, 4 players". */
  subLine: string | null;
  tables: VpsTable[];
  /** Selected when it opens ("Pick this table" in the game pop-up). */
  initialTableId: string | null;
  tournament: { id: string; name: string };
  /** The viewer's turn here: the pick starts the game. */
  turn: boolean;
  /** A6: the game is in cooldown, so the pick waits; the next window says how. */
  waits?: boolean;
  /** `null` = any of its tables. */
  onConfirm: (vpsTableId: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<string | 'any' | null>(
    initialTableId && tables.some(t => t.vpsTableId === initialTableId) ? initialTableId : null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const chosen = tables.find(t => t.vpsTableId === choice) ?? null;
  const verb = turn ? 'Start' : 'Queue';
  const confirmLabel = submitting
    ? 'Picking...'
    : waits && choice !== null
      ? 'Next'
    : choice === 'any'
      ? (turn ? 'Start: any table' : `Queue any table for ${tournament.name}`)
      : chosen
        ? (turn ? `${verb} ${versionLabel(chosen)}` : `${verb} ${versionLabel(chosen)} for ${tournament.name}`)
        : 'Choose a table';

  const confirm = async () => {
    if (choice === null) return;
    setSubmitting(true);
    setError('');
    try {
      await onConfirm(choice === 'any' ? null : choice);
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : 'Failed to pick game');
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={o => { if (!o) onClose(); }}
      tone="cyan"
      size="lg"
      sheet
      label={`Pick a table · ${tournament.name}`}
      title={gameName}
      description={(
        <>
          <span className="block">
            {subLine ? `${subLine}. ` : ''}VPS lists {tables.length} tables for this game; choose the one everyone plays.
          </span>
          <span className="block mt-1">
            {waits
              ? 'This game is in cooldown: it can be queued to wait.'
              : turn
              ? `Your turn in ${tournament.name}: this game starts right away if a slot is open.`
              : `Goes to the top of your queue for ${tournament.name}.`}
          </span>
        </>
      )}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={confirm} disabled={submitting || choice === null} data-testid="table-chooser-confirm">
            {confirmLabel}
          </Button>
        </>
      )}
    >
      <ul className="pk-choose" aria-label="Tables on VPS">
        {tables.map(t => {
          const on = choice === t.vpsTableId;
          const v = versionLabel(t);
          const when = updatedLabel(t.updatedAt);
          return (
            <li key={t.vpsTableId} className={`pk-choice${on ? ' pk-choice--on' : ''}`} data-testid={`table-choice-${t.vpsTableId}`}>
              <button type="button" className="pk-choice__pick" aria-pressed={on} onClick={() => setChoice(t.vpsTableId)}>
                {t.imageUrl ? (
                  <img className="pk-shot" src={t.imageUrl} alt={`The ${v} table`} loading="lazy" />
                ) : (
                  <span className="pk-shot pk-shot--none">No picture on VPS</span>
                )}
                <span className="pk-choice__info">
                  <span className="flex justify-between items-baseline gap-2 flex-wrap">
                    <span className="font-display font-bold text-sm text-primary">{v}</span>
                    {when && <span className="text-xs text-faint">Updated {when}</span>}
                  </span>
                  {t.authors.length > 0 && (
                    <span className="text-xs text-primary break-words"><span className="text-faint">By</span> {t.authors.join(', ')}</span>
                  )}
                  {(t.tableFormat || t.features.length > 0) && (
                    <span className="flex gap-1 flex-wrap">
                      {t.tableFormat && <span className="pk-feat">{t.tableFormat}</span>}
                      {t.features.map(f => <span key={f} className="pk-feat">{f}</span>)}
                    </span>
                  )}
                  {t.note && <span className="text-xs text-muted break-words whitespace-pre-line">{t.note}</span>}
                </span>
              </button>
              {t.downloadUrls[0] && (
                <span className="pk-choice__dl">
                  <a className="pk-dl" href={t.downloadUrls[0]} target="_blank" rel="noopener noreferrer">
                    Download page on {t.downloadHost ?? 'the web'} <span aria-hidden="true">&#8599;</span>
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className="pk-any"
        aria-pressed={choice === 'any'}
        onClick={() => setChoice('any')}
        data-testid="table-chooser-any"
      >
        Any of these is fine: players play the build they have
      </button>
      {error && (
        <div className="mt-3 px-3 py-2 rounded-lg bg-neon-coral/10 border border-neon-coral/30">
          <p className="text-xs ink-danger">{error}</p>
        </div>
      )}
    </Dialog>
  );
}
