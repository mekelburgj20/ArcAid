import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useToast } from '../components/Toast';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { SearchInput } from '../components/parts/Field';
import { SkeletonRows } from '../components/parts/Skeleton';
import ConfirmModal from '../components/ConfirmModal';
import { parseServerDate } from '../lib/format';

/**
 * A35 (v2.235.0) — Game names: merge room history recorded under a name the
 * catalogue does not have ("Arkanoid") into a catalogue game ("Arkanoid
 * (Pinball)"). Super-admin, every room, one (room, name) at a time, with a
 * preview of every row that moves and an exact Undo (owner 2026-11-08).
 */

interface Suggestion {
  id: string; name: string; manufacturer: string | null; year: number | null; platforms: string[]; atgames: boolean; sure?: boolean;
}
interface Orphan {
  roomId: string; roomName: string; roomSlug: string; name: string; spellings: string[];
  counts: { games: number; activeGames: number; scores: number; communityScores: number; comments: number };
  lastScoreAt: string | null; suggestions: Suggestion[];
}
interface Preview {
  roomId: string; fromName: string; spellings: string[]; to: { id: string; name: string };
  counts: { games: number; activeGames: number; scores: number; communityScores: number; comments: number; library: 'rename' | 'merge' | 'none'; suppressions: number };
  blockers: string[]; warnings: string[];
}
interface Reconcile {
  id: string; roomId: string; roomName: string | null; fromName: string; toName: string;
  counts: Partial<Preview['counts']>; createdAt: string; undoneAt: string | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function usage(c: Orphan['counts']): string {
  const parts: string[] = [];
  if (c.scores) parts.push(plural(c.scores, 'score'));
  if (c.communityScores) parts.push(plural(c.communityScores, 'community score'));
  if (c.games) parts.push(plural(c.games, 'game') + (c.activeGames ? ` (${c.activeGames} live)` : ''));
  if (c.comments) parts.push(plural(c.comments, 'comment'));
  return parts.join(' · ') || 'no rows';
}

function SuggestionLabel({ s }: { s: Suggestion }) {
  const meta = [s.manufacturer, s.year].filter(Boolean).join(', ');
  return (
    <span className="min-w-0 wrap-anywhere">
      <span className="text-primary">{s.name}</span>
      {meta && <span className="text-muted"> · {meta}</span>}
      {s.atgames && <span className="ml-2 text-xs px-1.5 py-0.5 rounded border border-neon-cyan/40 text-neon-cyan align-middle">AtGames</span>}
    </span>
  );
}

function OrphanRow({ orphan, onMerged }: { orphan: Orphan; onMerged: () => void }) {
  const { toast } = useToast();
  const searchId = useId();
  const [target, setTarget] = useState<Suggestion | null>(orphan.suggestions[0]?.sure ? orphan.suggestions[0] : null);
  const [extra, setExtra] = useState<Suggestion[]>([]);
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    clearTimeout(timer.current);
    if (query.trim().length < 2) return;
    timer.current = setTimeout(async () => {
      try {
        const res = await api.get<{ games: Suggestion[] }>(`/admin/game-names/catalogue-search?q=${encodeURIComponent(query.trim())}`);
        setExtra(res.games);
      } catch { setExtra([]); }
    }, 250);
    return () => clearTimeout(timer.current);
  }, [query]);

  const choices = [...orphan.suggestions, ...extra.filter(e => !orphan.suggestions.some(s => s.id === e.id))];

  const runPreview = async (t: Suggestion | null = target) => {
    if (!t) return;
    setBusy(true);
    try {
      setPreview(await api.post<Preview>('/admin/game-names/preview', { roomId: orphan.roomId, fromName: orphan.name, toGlobalGameId: t.id }));
    } catch (err) {
      toast((err as Error).message || 'Preview failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  const merge = async () => {
    if (!target) return;
    setConfirming(false);
    setBusy(true);
    try {
      await api.post('/admin/game-names/reconcile', { roomId: orphan.roomId, fromName: orphan.name, toGlobalGameId: target.id });
      toast(`Merged "${orphan.name}" into "${target.name}" in ${orphan.roomName}`, 'success');
      onMerged();
    } catch (err) {
      toast((err as Error).message || 'Merge failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="rounded bg-raised/60 px-3 py-3" data-testid="orphan-row">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium text-primary wrap-anywhere">"{orphan.name}"</span>
        {orphan.spellings.length > 1 && <span className="text-[13px] text-muted">also {orphan.spellings.slice(1).map(s => `"${s}"`).join(', ')}</span>}
        <span className="text-[13px] text-muted">{usage(orphan.counts)}</span>
        {orphan.lastScoreAt && <span className="text-[13px] text-muted">last score {parseServerDate(orphan.lastScoreAt)?.toLocaleDateString() ?? orphan.lastScoreAt}</span>}
      </div>

      <fieldset className="mx-0 mt-3 mb-0 min-w-0 border-0 p-0">
        <legend className="p-0 text-[13px] text-muted">Merge into</legend>
        {choices.length === 0 && <p className="my-1 text-[13px] text-muted">No close catalogue match. Search below.</p>}
        {choices.map(s => (
          <label key={s.id} className="flex cursor-pointer items-start gap-2 py-1 text-sm pointer-coarse:min-h-11 pointer-coarse:items-center">
            <input
              type="radio" name={`target-${orphan.roomId}-${orphan.name}`} className="mt-1 pointer-coarse:mt-0"
              checked={target?.id === s.id}
              onChange={() => { setTarget(s); setPreview(null); }}
            />
            <SuggestionLabel s={s} />
          </label>
        ))}
      </fieldset>
      <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-3">
        <SearchInput
          id={searchId} label="Another game" placeholder="Search the catalogue" value={query}
          onChange={e => setQuery(e.target.value)}
          className="min-w-0 flex-1 basis-60 sm:max-w-sm"
        />
        <div className="flex flex-wrap gap-2 pb-1" role="group" aria-label={`Actions for ${orphan.name}`}>
          <Button variant="secondary" size="sm" disabled={!target || busy} onClick={() => runPreview()}>Preview</Button>
          <Button
            size="sm"
            disabled={!target || busy || !preview || preview.to.id !== target?.id || preview.blockers.length > 0}
            onClick={() => setConfirming(true)}
          >Merge</Button>
        </div>
      </div>

      {preview && preview.to.id === target?.id && (
        <div className="mt-3 grid gap-1 border-l-2 border-neon-cyan pl-3 text-[13px] *:m-0" data-testid="reconcile-preview" role="status">
          <p className="text-primary">
            In {orphan.roomName}, "{preview.spellings.join('" / "')}" becomes "{preview.to.name}":
          </p>
          <p className="text-muted">
            {plural(preview.counts.scores, 'score')}, {plural(preview.counts.communityScores, 'community score')},{' '}
            {plural(preview.counts.games, 'game')}, {plural(preview.counts.comments, 'comment')}
            {preview.counts.library !== 'none' && `, the room's game-list entry (${preview.counts.library === 'merge' ? 'merged into the existing one' : 'renamed'})`}
            {preview.counts.suppressions > 0 && `, ${plural(preview.counts.suppressions, 'deleted-score marker')}`}.
          </p>
          {preview.warnings.map(w => <p key={w} className="text-neon-amber">{w}</p>)}
          {preview.blockers.map(b => <p key={b} className="ink-danger">Can't merge: {b}</p>)}
          {preview.blockers.length === 0 && <p className="text-muted">Merges can be undone below.</p>}
        </div>
      )}

      {confirming && target && preview && (
        <ConfirmModal
          title="Merge game name"
          message={`Rename "${orphan.name}" to "${target.name}" in ${orphan.roomName}: ${plural(preview.counts.scores + preview.counts.communityScores, 'score')} and ${plural(preview.counts.games, 'game')} move. You can undo this.`}
          confirmLabel="Merge"
          onConfirm={merge}
          onCancel={() => setConfirming(false)}
        />
      )}
    </li>
  );
}

interface Loaded { orphans: Orphan[]; history: Reconcile[]; error?: string }

async function fetchAll(): Promise<Loaded> {
  try {
    const [o, h] = await Promise.all([
      api.get<{ orphans: Orphan[] }>('/admin/game-names/orphans'),
      api.get<{ reconciles: Reconcile[] }>('/admin/game-names/reconciles'),
    ]);
    return { orphans: o.orphans, history: h.reconciles };
  } catch (err) {
    return { orphans: [], history: [], error: (err as Error).message || 'Could not load game names' };
  }
}

export default function GameNameReconcile() {
  const { toast } = useToast();
  const [orphans, setOrphans] = useState<Orphan[] | null>(null);
  const [history, setHistory] = useState<Reconcile[]>([]);
  const [undoTarget, setUndoTarget] = useState<Reconcile | null>(null);
  const [failed, setFailed] = useState(false);
  const [reading, setReading] = useState(false);

  const apply = useCallback((data: Loaded) => {
    setFailed(!!data.error);
    if (data.error) {
      toast(data.error, 'error');
      return;
    }
    setOrphans(data.orphans);
    setHistory(data.history);
  }, [toast]);

  const load = useCallback(async () => {
    setReading(true);
    apply(await fetchAll());
    setReading(false);
  }, [apply]);

  useEffect(() => {
    let alive = true;
    void fetchAll().then(data => { if (alive) apply(data); });
    return () => { alive = false; };
  }, [apply]);

  const undo = async (r: Reconcile) => {
    setUndoTarget(null);
    try {
      await api.post(`/admin/game-names/reconciles/${r.id}/undo`, {});
      toast(`Undid "${r.fromName}" → "${r.toName}"`, 'success');
      await load();
    } catch (err) {
      toast((err as Error).message || 'Undo failed', 'error');
    }
  };

  const byRoom = new Map<string, Orphan[]>();
  for (const o of orphans ?? []) byRoom.set(o.roomId, [...(byRoom.get(o.roomId) ?? []), o]);

  return (
    <PageShell width="admin">
      <PageTitle
        title="Game Names"
        sub="Names in room history that match no catalogue game."
        actions={<Button variant="secondary" size="sm" onClick={load} disabled={reading}>{reading ? 'Checking…' : 'Check again'}</Button>}
      />
      <div className="mt-6 grid gap-5">
        <p className="m-0 max-w-[90ch] text-sm text-muted">
          Scores under these names do not join the catalogue game, the Global Scoreboard or AtGames (for example
          "Arkanoid", where the catalogue has "Arkanoid (Pinball)"). Merge one room at a time: the same name in another
          room may be another game.
        </p>
        {failed && <p className="m-0 text-sm ink-danger" role="alert">Could not load the game names. Press Check again.</p>}
        {orphans === null && !failed && <Panel title="Names to match"><SkeletonRows count={4} label="Loading game names" /></Panel>}
        {orphans?.length === 0 && !failed && (
          <Panel title="Names to match"><p className="m-0 text-sm text-muted">Every game name in room history matches a catalogue game.</p></Panel>
        )}

        {[...byRoom.entries()].map(([roomId, list]) => (
          <Panel key={roomId} title={list[0]!.roomName}>
            <p className="mt-0 mb-3 text-[13px] text-muted">{plural(list.length, 'name')}</p>
            <ul className="m-0 grid list-none gap-2 p-0 2xl:grid-cols-2" aria-label={`Names in ${list[0]!.roomName}`}>
              {list.map(o => <OrphanRow key={`${o.roomId}:${o.name}`} orphan={o} onMerged={load} />)}
            </ul>
          </Panel>
        ))}

        {history.length > 0 && (
          <Panel title="Merged">
            <ul className="m-0 list-none space-y-2 p-0" aria-label="Merged names">
              {history.map(r => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded bg-raised/60 px-3 py-3 text-sm">
                  <div className="min-w-0">
                    <div className="text-primary wrap-anywhere">"{r.fromName}" → "{r.toName}"</div>
                    <div className="text-[13px] text-muted">
                      {r.roomName ?? 'A room that is gone'} · {parseServerDate(r.createdAt)?.toLocaleString() ?? r.createdAt}
                    </div>
                  </div>
                  {r.undoneAt
                    ? <span className="text-[13px] text-muted">Undone</span>
                    : <Button variant="secondary" size="xs" onClick={() => setUndoTarget(r)}>Undo</Button>}
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>

      {undoTarget && (
        <ConfirmModal
          title="Undo merge"
          message={`Put "${undoTarget.fromName}" back in ${undoTarget.roomName ?? 'that room'}? Only the rows this merge changed are restored; scores added since stay under "${undoTarget.toName}".`}
          confirmLabel="Undo"
          onConfirm={() => undo(undoTarget)}
          onCancel={() => setUndoTarget(null)}
        />
      )}
    </PageShell>
  );
}
