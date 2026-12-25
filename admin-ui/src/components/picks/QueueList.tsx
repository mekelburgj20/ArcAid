import { useRef, useState } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import type { QueuedGame } from './types';

/** Why a held row waits, or that it waits no longer (A6). */
function holdLine(q: QueuedGame): { text: string; cls: string } {
  const days = q.daysUntilAvailable;
  const state = q.exception?.state;
  if (state === 'allowed') return { text: 'Allowed once by an admin. It plays at your next turn.', cls: 'pk-line--turn' };
  if (days === 0) return { text: 'Its cooldown is over. It plays at your next turn.', cls: 'pk-line--turn' };
  const hold = `On hold: cooldown${days ? `, ${days} day${days === 1 ? '' : 's'} left` : ''}.`;
  return {
    cls: 'pk-line--amber',
    text: state === 'pending' ? `${hold} You asked for an exception; a room admin decides.`
      : state === 'denied' ? `${hold} An admin did not allow an exception, so it plays when the cooldown ends.`
      : `${hold} It keeps its place and plays when the cooldown ends.`,
  };
}

/**
 * My queue's rows for ONE tournament (A51.3; the queue logic is F2/F3/F4's,
 * owner ruling 2026-08-27). Numbered, names wrap, the amber lines say in plain
 * words why a row waits. Held rows keep their place: no grip, no moves. Every
 * reorder (drag, arrows, To top) is one full ordered id list for this
 * tournament, handed to `onReorder` (the page's single PUT).
 */
export default function QueueList({ rows, subFor, tableFor, ineligibleIds, highlightRowId, onReorder, onRemove, onAsk, askingId }: {
  rows: QueuedGame[];
  /** "Bally · 1990" for a queued game (or its A51.2 label), when the tournament's list knows it. */
  subFor: (row: QueuedGame) => string | null;
  /** A51.4: "table v2.0 by Bord and 1 other" / "any of its 3 tables", once the game's tables are known. */
  tableFor?: (row: QueuedGame) => string | null;
  ineligibleIds: Set<string>;
  highlightRowId: string | null;
  onReorder: (orderedIds: string[]) => void;
  onRemove: (id: string) => void;
  /** A6: ask the room's admins to allow a held row once. */
  onAsk?: (row: QueuedGame) => void;
  /** The row whose request is on its way. */
  askingId?: string | null;
}) {
  const heldCount = rows.filter(r => r.held).length;

  // Live drag: pointer events, no library. Row nodes are tracked so a drag
  // hit-tests real row positions (rows wrap to several lines on phones).
  // `drag` draws the rows; `dragRef` is the same value, current between
  // renders, so pointermove and pointerup always work from the newest order.
  const [drag, setDrag] = useState<{ id: string; order: string[] } | null>(null);
  const dragRef = useRef<{ id: string; order: string[] } | null>(null);
  const rowEls = useRef<Map<string, HTMLLIElement>>(new Map());
  const rects = useRef<{ id: string; top: number; height: number }[]>([]);

  const displayRows = drag
    ? drag.order.map(id => rows.find(r => r.id === id)).filter((r): r is QueuedGame => !!r)
    : rows;

  const move = (index: number, direction: 'up' | 'down') => {
    const swap = direction === 'up' ? index - 1 : index + 1;
    if (swap < 0 || swap >= rows.length) return;
    if (rows[index]?.held || rows[swap]?.held) return;
    const ids = rows.map(r => r.id);
    [ids[index], ids[swap]] = [ids[swap]!, ids[index]!];
    onReorder(ids);
  };

  /** To top: the first place after any held rows. */
  const toTop = (id: string) => {
    const target = rows.find(r => r.id === id);
    if (!target || target.held) return;
    onReorder([
      ...rows.filter(r => r.held).map(r => r.id),
      id,
      ...rows.filter(r => !r.held && r.id !== id).map(r => r.id),
    ]);
  };

  const startDrag = (id: string) => (e: React.PointerEvent) => {
    const target = rows.find(r => r.id === id);
    if (!target || target.held) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    rects.current = rows.map(r => {
      const rect = rowEls.current.get(r.id)?.getBoundingClientRect();
      return { id: r.id, top: rect?.top ?? 0, height: rect?.height ?? 48 };
    });
    dragRef.current = { id, order: rows.map(r => r.id) };
    setDrag(dragRef.current);
  };

  const dragMove = (e: React.PointerEvent) => {
    const prev = dragRef.current;
    if (!prev) return;
    const list = rects.current;
    let targetIndex = list.length - 1;
    for (let i = 0; i < list.length; i++) {
      if (e.clientY < list[i]!.top + list[i]!.height / 2) { targetIndex = i; break; }
    }
    targetIndex = Math.max(targetIndex, heldCount);
    const current = prev.order.indexOf(prev.id);
    if (targetIndex === current) return;
    const order = [...prev.order];
    order.splice(current, 1);
    order.splice(targetIndex, 0, prev.id);
    dragRef.current = { ...prev, order };
    setDrag(dragRef.current);
  };

  // Commit from the ref, never the render's `drag`: a pointerup can land
  // before React re-renders after the last pointermove, and that closure
  // would hold an older order.
  const endDrag = () => {
    const done = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (done) onReorder(done.order);
  };

  return (
    <ol className="pk-qlist" data-testid="picks-queue-rows">
      {displayRows.map((q, idx) => {
        const inelig = !q.held && ineligibleIds.has(q.id);
        const sub = subFor(q);
        const table = tableFor?.(q) ?? null;
        const hold = q.held ? holdLine(q) : null;
        const cls = `pk-qrow${drag?.id === q.id ? ' pk-qrow--drag' : ''}${highlightRowId === q.id ? ' pk-qrow--fresh' : ''}`;
        return (
          <li
            key={q.id}
            // Only writes the Map in the commit phase; render never reads it.
            ref={(el) => { if (el) rowEls.current.set(q.id, el); else rowEls.current.delete(q.id); }}
            className={cls}
            data-testid={`picks-queue-row-${q.id}`}
          >
            {q.held ? (
              <span aria-hidden="true" />
            ) : (
              <span
                role="button"
                aria-label={`Drag to reorder ${q.game_name}`}
                data-testid={`picks-queue-grip-${q.id}`}
                className="pk-grip"
                onPointerDown={startDrag(q.id)}
                onPointerMove={dragMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
              >
                <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3" cy="3" r="1.5" /><circle cx="9" cy="3" r="1.5" />
                  <circle cx="3" cy="8" r="1.5" /><circle cx="9" cy="8" r="1.5" />
                  <circle cx="3" cy="13" r="1.5" /><circle cx="9" cy="13" r="1.5" />
                </svg>
              </span>
            )}
            <span className="pk-qnum">{idx + 1}</span>
            <div className="min-w-0 flex flex-col gap-[3px]">
              <p className="pk-qname">{q.game_name}</p>
              {sub && <p className="pk-line">{sub}</p>}
              {table && <p className="pk-line" data-testid={`picks-queue-table-${q.id}`}>{table}</p>}
              {hold ? (
                <p className={`pk-line ${hold.cls}`} data-testid={`picks-hold-chip-${q.id}`}>{hold.text}</p>
              ) : inelig ? (
                <p className="pk-line pk-line--amber" data-testid={`picks-cooldown-chip-${q.id}`}>
                  On cooldown. At the next rotation it waits here at the front and your next game plays instead.
                </p>
              ) : null}
              {highlightRowId === q.id && <span className="pk-chip pk-chip--cyan self-start">Just added</span>}
              <div className="pk-qacts flex gap-1 flex-wrap mt-1">
                {q.exception?.canAsk && onAsk && (
                  <button type="button" className="pk-ibtn" onClick={() => onAsk(q)} disabled={askingId === q.id}
                    aria-label={`Ask for an exception for ${q.game_name}`}>
                    Ask for an exception
                  </button>
                )}
                {!q.held && idx > heldCount && (
                  <button type="button" className="pk-ibtn" onClick={() => toTop(q.id)} aria-label={`Move ${q.game_name} to the top`}>
                    To top
                  </button>
                )}
                <button
                  type="button"
                  className="pk-ibtn"
                  onClick={() => move(idx, 'up')}
                  disabled={idx === 0 || !!q.held || !!displayRows[idx - 1]?.held}
                  aria-label={`Move ${q.game_name} up`}
                >
                  <ChevronUp size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pk-ibtn"
                  onClick={() => move(idx, 'down')}
                  disabled={idx === displayRows.length - 1 || !!q.held || !!displayRows[idx + 1]?.held}
                  aria-label={`Move ${q.game_name} down`}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pk-ibtn pk-ibtn--remove"
                  onClick={() => onRemove(q.id)}
                  aria-label={`Remove ${q.game_name} from the queue`}
                >
                  <X size={14} aria-hidden="true" />Remove
                </button>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
