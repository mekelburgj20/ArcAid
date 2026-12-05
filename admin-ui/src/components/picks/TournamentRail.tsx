import { useEffect, useRef } from 'react';
import { Skeleton } from '../parts/Skeleton';
import type { RailChip, RailItem, RailLine } from './railItems';

/**
 * The tournament rail (A51.3, Redesign B): the page's ONE tournament switch.
 * One card per running tournament, in the room's order, each with its own
 * state, so "which tournament am I picking for" is answered by where you are.
 * The selected card wears the lead colour and a notch into the pane it
 * controls. Under 760 px it is a strip of cards you swipe sideways
 * (`picks.css`). A room with one tournament has no rail at all.
 */

const CHIP_CLASS: Record<NonNullable<RailChip['tone']> | 'plain', string> = {
  plain: 'pk-chip', turn: 'pk-chip pk-chip--turn', cyan: 'pk-chip pk-chip--cyan', amber: 'pk-chip pk-chip--amber',
};
const LINE_CLASS: Record<NonNullable<RailLine['tone']> | 'plain', string> = {
  plain: 'pk-line', strong: 'pk-line pk-line--strong', turn: 'pk-line pk-line--turn', faint: 'pk-line pk-line--faint',
};

export default function TournamentRail({ items, selectedId, onSelect, footnote, loading = false }: {
  items: RailItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** The quiet line under the rail on wide screens. */
  footnote?: string | null;
  /** Skeleton cards while the tournaments load. */
  loading?: boolean;
}) {
  const listRef = useRef<HTMLUListElement | null>(null);

  // On a phone the rail scrolls sideways: bring the selected card into view
  // (a link with ?t= can open on the fourth card). Only the strip scrolls,
  // never the page.
  useEffect(() => {
    const ul = listRef.current;
    if (!ul || ul.scrollWidth <= ul.clientWidth) return;
    const card = ul.querySelector<HTMLElement>('[aria-current="true"]');
    const li = card?.closest('li');
    if (!li) return;
    const left = li.offsetLeft;
    if (left < ul.scrollLeft || left + li.offsetWidth > ul.scrollLeft + ul.clientWidth) {
      ul.scrollTo?.({ left: Math.max(0, left - 4) });
    }
  }, [selectedId, items.length]);

  if (loading) {
    return (
      <nav aria-label="Tournaments" className="min-w-0" data-testid="picks-rail-loading">
        <p className="pk-kicker" style={{ marginBottom: 10 }}>Tournaments</p>
        <div role="status" aria-busy="true">
          <span className="sr-only">Loading the tournaments</span>
          <ul className="pk-rail" aria-hidden="true">
            {[0, 1, 2].map(i => (
              <li key={i}>
                <div className="pk-tcard pk-tcard--skel">
                  <Skeleton width="70%" height={14} />
                  <Skeleton width="45%" height={12} />
                  <Skeleton width="55%" height={12} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      </nav>
    );
  }

  return (
    <nav aria-label="Tournaments" className="min-w-0" data-testid="picks-rail">
      <p className="pk-kicker" style={{ marginBottom: 10 }}>Tournaments</p>
      <ul ref={listRef} className="pk-rail">
        {items.map(t => {
          const current = t.id === selectedId;
          return (
            <li key={t.id}>
              <button
                type="button"
                className="pk-tcard"
                aria-current={current ? 'true' : undefined}
                onClick={() => onSelect(t.id)}
                data-testid={`picks-rail-${t.id}`}
              >
                <span className="pk-tname">{t.name}</span>
                {t.chips.length > 0 && (
                  <span className="pk-chips">
                    {t.chips.map(c => <span key={c.text} className={CHIP_CLASS[c.tone ?? 'plain']}>{c.text}</span>)}
                  </span>
                )}
                {t.lines.map(l => <span key={l.text} className={LINE_CLASS[l.tone ?? 'plain']}>{l.text}</span>)}
              </button>
            </li>
          );
        })}
      </ul>
      {footnote && <p className="pk-line pk-line--faint pk-desk" style={{ marginTop: 12 }}>{footnote}</p>}
    </nav>
  );
}
