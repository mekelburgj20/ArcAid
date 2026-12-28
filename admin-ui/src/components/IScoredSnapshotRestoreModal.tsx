import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';

/**
 * Restore-from-iScored-snapshot modal (v2.117.0).
 *
 * Mirrors the Game States page's "Reconcile iScored" flow: a dry run comes back
 * first as a plan, the admin ticks what to act on, then Execute runs it inside a
 * serialized iScored session and reports per-game results. Restore is lossy in
 * four structural ways, so all four are stated above the list, where they are
 * read before the button however long the list is.
 */

export interface SnapshotInfo {
  gameroom: string;
  name: string;
  capturedAt: string;
  reason: string;
  games: number;
  scores: number;
  size: number;
  gamesCaptured: boolean;
  scoresCaptured: boolean;
}

interface RestorePlanGame {
  id: string;
  name: string;
  hidden: boolean;
  locked: boolean;
  tags: string[];
  scoreCount: number;
  localGameRows: { id: string; name: string }[];
}

interface RestorePlan {
  alreadyPresent: { id: string; name: string; liveId: string }[];
  toCreate: RestorePlanGame[];
}

interface RestoreGameResult {
  snapshotId: string;
  newId: string | null;
  name: string;
  scoresSubmitted: number;
  scoresRejected: number;
  relinkedLocalGames: number;
  error?: string;
}

export default function IScoredSnapshotRestoreModal({
  snapshot,
  onClose,
  onFinished,
}: {
  snapshot: SnapshotInfo;
  onClose: () => void;
  onFinished: (message: string, kind: 'success' | 'error') => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<RestoreGameResult[] | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const done = results !== null || error !== null;
  // iScored is being written: closing now would hide how it went, so it waits for the result.
  const locked = running && !done;

  const base = `/admin/iscored-snapshots/${encodeURIComponent(snapshot.gameroom)}/${encodeURIComponent(snapshot.name)}/restore`;

  // Another snapshot's plan is loading from the render that names it (X8.2).
  const snapshotChanged = useDepsChanged([snapshot.gameroom, snapshot.name]);
  if (snapshotChanged) setLoading(true);

  useEffect(() => {
    let cancelled = false;
    api.post<{ plan: RestorePlan }>(base, { dryRun: true })
      .then(res => {
        if (cancelled) return;
        setPlan(res.plan);
        // Pre-select everything missing — that is the whole point of a restore.
        setSelected(new Set(res.plan.toCreate.map(g => g.id)));
      })
      .catch(err => {
        if (!cancelled) setError(err.message || 'Could not build the restore plan');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.gameroom, snapshot.name]);

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const execute = async () => {
    setRunning(true);
    try {
      const res = await api.post<{ results: RestoreGameResult[] }>(base, {
        dryRun: false,
        gameIds: [...selected],
      });
      setResults(res.results);
      const created = res.results.filter(r => r.newId).length;
      const failed = res.results.filter(r => r.error).length;
      onFinished(
        `Restored ${created} of ${res.results.length} game(s)${failed > 0 ? ` — ${failed} failed` : ''}`,
        failed > 0 ? 'error' : 'success',
      );
    } catch (err) {
      onFinished((err as Error).message || 'Restore failed', 'error');
      setRunning(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={next => { if (!next && !locked) onClose(); }}
      label="Restore"
      title="Restore from snapshot"
      description={(
        <>
          <span className="font-mono break-all">{snapshot.gameroom}</span> ·{' '}
          {new Date(snapshot.capturedAt).toLocaleString()} · {snapshot.games} game(s), {snapshot.scores} score(s)
        </>
      )}
      size="md"
      initialFocusRef={closeRef}
      footer={(
        <>
          <Button ref={closeRef} variant="secondary" onClick={onClose} disabled={locked}>{done ? 'Close' : 'Cancel'}</Button>
          {plan && !done && !loading && (
            <Button onClick={execute} disabled={running || selected.size === 0} aria-busy={running || undefined}>
              {running ? 'Restoring…' : `Restore ${selected.size} game${selected.size === 1 ? '' : 's'}`}
            </Button>
          )}
        </>
      )}
    >
      {loading ? (
        <p className="text-sm text-muted py-4">Reading the live iScored game list…</p>
      ) : error ? (
        <p className="text-sm ink-danger py-4">{error}</p>
      ) : results ? (
        <>
          <div className="text-xs uppercase tracking-wider text-muted mb-2">Result</div>
          {results.length === 0 && <p className="text-sm text-muted py-2">Nothing was selected.</p>}
          {results.map(r => (
            <div key={r.snapshotId} className="flex items-start gap-2 py-1.5 text-sm border-b border-border/40 last:border-0">
              <span className={r.error ? 'ink-danger' : 'text-neon-green'}>{r.error ? '✕' : '✓'}</span>
              <div className="flex-1 min-w-0">
                <div className="text-primary break-words">{r.name}</div>
                {r.error ? (
                  <div className="text-xs ink-danger break-words">{r.error}</div>
                ) : (
                  <div className="text-xs text-muted">
                    new iScored id <span className="font-mono">{r.newId}</span> · {r.scoresSubmitted} score(s) submitted
                    {r.scoresRejected > 0 && `, ${r.scoresRejected} rejected`} · {r.relinkedLocalGames} local game row(s) re-linked
                  </div>
                )}
              </div>
            </div>
          ))}
        </>
      ) : plan ? (
        <div className="space-y-4">
          <div className="text-sm text-muted space-y-1">
            <div className="text-neon-amber font-medium">What a restore cannot bring back:</div>
            <ul className="list-disc pl-5 space-y-0.5">
              <li>iScored assigns <strong>new game IDs</strong> — the old IDs are gone (Arcaid's game rows are re-linked automatically).</li>
              <li>Score <strong>dates become the restore time</strong> — iScored accepts no date on submit.</li>
              <li><strong>Score photos are not restored.</strong></li>
              <li>Only each player's <strong>best score</strong> comes back, not their full history on the game.</li>
            </ul>
          </div>

          {plan.toCreate.length > 0 ? (
            <div>
              <div className="text-xs uppercase tracking-wider text-neon-cyan mb-1">
                Missing from iScored — tick to recreate
              </div>
              {plan.toCreate.map(g => (
                <label key={g.id} className="flex flex-wrap items-center gap-x-2 py-1.5 px-2 rounded hover:bg-white/5 cursor-pointer text-sm">
                  <input
                    type="checkbox"
                    checked={selected.has(g.id)}
                    onChange={() => toggle(g.id)}
                    disabled={locked}
                    className="accent-neon-cyan"
                  />
                  <span className="text-primary flex-1 min-w-40 break-words">{g.name}</span>
                  {g.tags.length > 0 && <span className="text-xs text-muted shrink-0">{g.tags.join(', ')}</span>}
                  <span className="text-xs text-muted shrink-0">
                    {g.scoreCount} player best{g.scoreCount === 1 ? '' : 's'}
                    {g.localGameRows.length > 0 && ` · ${g.localGameRows.length} local row(s)`}
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-sm text-neon-green">
              Every game in this snapshot is already on iScored — nothing to restore.
            </p>
          )}

          {plan.alreadyPresent.length > 0 && (
            <div>
              <div className="text-xs uppercase tracking-wider text-muted mb-1">
                Already on iScored — skipped
              </div>
              {plan.alreadyPresent.map(g => (
                <div key={g.id} className="flex items-center gap-2 py-1.5 px-2 text-sm text-muted">
                  <span aria-hidden="true">—</span>
                  <span className="flex-1 min-w-0 break-words">{g.name}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}
