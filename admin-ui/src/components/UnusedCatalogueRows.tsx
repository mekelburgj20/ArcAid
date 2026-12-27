import { useRef, useState } from 'react';
import { api } from '../lib/api';
import { errorText } from './addGame/types';
import Button from './parts/Button';
import Dialog from './parts/Dialog';
import type { DeleteUnusedResult, HealthRow } from '../lib/catalogueHealth';

/** The server refuses more in one go (`DELETE_UNUSED_MAX`). */
const MOST_AT_ONCE = 50;

const rows = (n: number) => `${n} row${n === 1 ? '' : 's'}`;

function makerYear(r: HealthRow): string {
  return [r.manufacturer, r.year].filter(Boolean).join(' ') || 'maker and year unknown';
}

/** What to know before ticking a row from these imports. */
function sourceNote(from: string | null): string | null {
  if (from === 'wizard') return 'Old Wizard row: if it is a copy of a VPS game, merge it under Old Wizard Rows instead.';
  if (from === 'fx-vr' || from === 'fx-classic-vr') return 'Sync FX VR adds it again if its list still names it.';
  return null;
}

/**
 * C23.6 (owner 2026-12-26) — the rows of "No source id, nothing uses it": the
 * owner reviews them and deletes the ones they tick. Nothing starts ticked and
 * there is no tick-all. The server tests every row again as it deletes it; the
 * answer says what happened to each.
 */
export default function UnusedCatalogueRows({ items, onChanged }: { items: HealthRow[]; onChanged: () => void }) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [asking, setAsking] = useState(false);
  /** What the dialog names, and exactly what is sent. */
  const [asked, setAsked] = useState<HealthRow[]>([]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DeleteUnusedResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Only what is on screen: a tick on a row a fresh check took off the list is no tick.
  const chosen = items.filter(r => ticked.has(r.id));
  const full = chosen.length >= MOST_AT_ONCE;

  const toggle = (id: string) => setTicked(prev => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const remove = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.post<DeleteUnusedResult>('/admin/catalogue/health/delete-unused', { ids: asked.map(r => r.id) }));
      setTicked(new Set());
      onChanged();
    } catch (err) {
      setError(errorText(err, 'The rows could not be deleted.'));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };

  const kept = result ? [...result.skipped, ...result.failed] : [];

  return (
    <div>
      {error && <p role="alert" className="text-sm ink-danger mb-3">{error}</p>}
      {result && (
        <div role="status" className="part-panel mb-3 text-sm" data-testid="unused-result">
          <p className="m-0 font-medium text-primary">
            {result.deleted.length > 0 ? `Deleted ${rows(result.deleted.length)}` : 'Nothing was deleted'}
            {kept.length > 0 && `, kept ${rows(kept.length)}`}.
          </p>
          <ul className="list-disc pl-5 mt-2 mb-0 space-y-1 text-muted">
            {kept.map(r => <li key={r.id}><span className="text-primary">{r.name ?? 'A row'}</span>: kept. {r.reason}.</li>)}
            {result.deleted.map(r => <li key={r.id}><span className="text-primary">{r.name}</span>: deleted.</li>)}
          </ul>
        </div>
      )}

      {items.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-2">
            <Button variant="danger" size="sm" disabled={chosen.length === 0 || busy} onClick={() => { setAsked(chosen); setAsking(true); }}>
              Delete {rows(chosen.length)}
            </Button>
            <span className="text-xs text-muted">
              {full ? `${MOST_AT_ONCE} is the most one go takes.` : 'Tick the rows to delete.'}
            </span>
          </div>
          <ul className="list-none p-0 m-0" aria-label="Rows nothing uses">
            {items.map(r => {
              const note = sourceNote(r.imported_from);
              return (
                <li key={r.id} className="flex items-start gap-3 text-sm">
                  <label className="grid place-items-center w-11 h-11 -ml-3 shrink-0 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ticked.has(r.id)}
                      disabled={busy || (full && !ticked.has(r.id))}
                      onChange={() => toggle(r.id)}
                      aria-label={`Tick ${r.name}, ${makerYear(r)}`}
                    />
                  </label>
                  <div className="min-w-0 py-2.5">
                    <div className="flex flex-wrap gap-x-2">
                      <a href={`/games/${r.id}`} target="_blank" rel="noreferrer" className="text-neon-cyan hover:underline break-words min-w-0">
                        {r.name}
                      </a>
                      <span className="text-muted">{makerYear(r)}</span>
                      <span className="text-xs text-faint self-center">{r.imported_from ? `from ${r.imported_from}` : 'no source'}</span>
                    </div>
                    {note && <p className="m-0 text-xs text-muted">{note}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <Dialog
        open={asking}
        onOpenChange={open => { if (!open && !busy) setAsking(false); }}
        tone="red"
        label="Delete"
        initialFocusRef={cancelRef}
        title={`Delete ${rows(asked.length)} from the catalogue?`}
        description="This cannot be undone. A row something has started using is kept."
        footer={(
          <>
            <Button ref={cancelRef} variant="secondary" onClick={() => setAsking(false)} disabled={busy}>Cancel</Button>
            <Button variant="danger" onClick={() => void remove()} disabled={busy} aria-busy={busy || undefined}>
              Delete {rows(asked.length)}
            </Button>
          </>
        )}
      >
        <ul className="list-disc pl-5 m-0 space-y-1 text-sm" aria-label="Rows to delete">
          {asked.map(r => <li key={r.id} className="break-words">{r.name} <span className="text-muted">({makerYear(r)})</span></li>)}
        </ul>
      </Dialog>
    </div>
  );
}
