import { useEffect, useId, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useConfirm } from '../hooks/useConfirm';
import Panel from './parts/Panel';
import Button from './parts/Button';
import { SearchInput } from './parts/Field';
import { answerClass, chipClass, textButtonClass } from '../lib/chipClass';
import { AlertTriangle, ArrowRight, GitMerge, RefreshCw, Search } from 'lucide-react';

/**
 * C14 (v2.257.0) — Super Admin -> Global Catalogue -> Old Wizard Rows.
 *
 * The README-era Wizard import left rows with no VPS id that copy a VPS game
 * under the README's spelling ("Addams Family, The", "Medusa - JP"). The
 * server proposes a survivor for each (`GET /admin/catalogue/old-wizard-rows`)
 * and pre-ticks only the pairs nothing argues against; the owner ticks the
 * rest, can point any row at another catalogue game, and merges. Every merge
 * is `GlobalGameService.merge`: scores, ratings, My Tables and room links move.
 *
 * C19 (v2.258.0): every candidate game says whether LU's Wizard installs it
 * today ("On the Wizard", its folders from `wizard_table_slugs`), and when one
 * of those folders is the old row's own.
 */

export interface OldWizardTarget {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  vps_id: string | null;
  /** Table Manager folders the Wizard installs for this game today; empty = not on the Wizard. */
  wizardFolders: string[];
}

export interface OldWizardRowPlan {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  status: string;
  folder: string | null;
  counts: {
    globalScores: number;
    globalPlayers: number;
    ratings: number;
    comments: number;
    myTables: number;
    pins: number;
    roomGames: number;
    activeRoomGames: number;
  };
  suggestion: {
    target: OldWizardTarget;
    tier: 'folder' | 'name' | 'maker_year';
    disagreements: string[];
    conflict: string | null;
  } | null;
  alternatives: OldWizardTarget[];
  preselect: boolean;
}

interface Preview {
  rows: OldWizardRowPlan[];
  summary: { total: number; suggested: number; preselected: number; ambiguous: number; none: number };
}

interface MergeResult {
  merged: Array<{ sourceId: string; targetId: string; scoresMoved: number }>;
  failed: Array<{ sourceId: string; targetId: string; error: string }>;
}

type Filter = 'all' | 'ticked' | 'unticked' | 'needs';

const TIER_LABEL: Record<string, string> = {
  folder: 'Same Wizard folder',
  name: 'Same name',
  maker_year: 'Similar name, same maker and year',
};

function makerYear(g: { manufacturer: string | null; year: number | null }): string {
  const parts = [g.manufacturer, g.year ? String(g.year) : null].filter(Boolean);
  return parts.length ? parts.join(' ') : 'maker and year unknown';
}

/**
 * "On the Wizard": LU's Table Manager installs this game today. "Same folder"
 * when one of its folders is the old row's own, the strongest sign the two are
 * one table.
 */
function WizardMark({ target, oldFolder, showFolders = false }: {
  target: OldWizardTarget;
  oldFolder: string | null;
  showFolders?: boolean;
}) {
  const folders = target.wizardFolders ?? [];
  if (folders.length === 0) return null;
  const sameFolder = !!oldFolder && folders.some(f => f.toLowerCase() === oldFolder.toLowerCase());
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1.5" title={`Wizard folders: ${folders.join(', ')}`}>
      <span className="rounded border border-neon-green/60 px-1.5 text-xs whitespace-nowrap text-neon-green">
        On the Wizard{sameFolder ? ' · same folder' : ''}
      </span>
      {showFolders && <span className="text-[13px] text-muted wrap-anywhere">{folders.join(', ')}</span>}
    </span>
  );
}

function holdings(c: OldWizardRowPlan['counts']): string {
  const parts: string[] = [];
  if (c.globalScores) parts.push(`${c.globalScores} Global score${c.globalScores === 1 ? '' : 's'} (${c.globalPlayers} player${c.globalPlayers === 1 ? '' : 's'})`);
  if (c.ratings) parts.push(`${c.ratings} rating${c.ratings === 1 ? '' : 's'}`);
  if (c.comments) parts.push(`${c.comments} comment${c.comments === 1 ? '' : 's'}`);
  if (c.myTables) parts.push(`in ${c.myTables} player${c.myTables === 1 ? "'s" : "s'"} My Tables`);
  if (c.pins) parts.push(`${c.pins} pin${c.pins === 1 ? '' : 's'}`);
  if (c.roomGames) parts.push(`${c.roomGames} room game${c.roomGames === 1 ? '' : 's'}${c.activeRoomGames ? ` (${c.activeRoomGames} live)` : ''}`);
  return parts.length ? parts.join(' · ') : 'Holds nothing';
}

export default function OldWizardRowsCard() {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  /** Survivors the owner chose instead of (or in the absence of) a suggestion. */
  const [chosen, setChosen] = useState<Record<string, OldWizardTarget>>({});
  const [filter, setFilter] = useState<Filter>('all');
  const [merging, setMerging] = useState(false);
  const [ask, confirmDialog] = useConfirm();
  const [result, setResult] = useState<MergeResult | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<Preview>('/admin/catalogue/old-wizard-rows');
      setPreview(data);
      setTicked(new Set(data.rows.filter(r => r.preselect).map(r => r.id)));
      setChosen({});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the old Wizard rows');
    } finally {
      setLoading(false);
    }
  };

  const targetOf = (r: OldWizardRowPlan): OldWizardTarget | null => chosen[r.id] ?? r.suggestion?.target ?? null;

  const visible = useMemo(() => (preview?.rows ?? []).filter(r => {
    if (filter === 'ticked') return ticked.has(r.id);
    if (filter === 'unticked') return !ticked.has(r.id) && !!(chosen[r.id] ?? r.suggestion);
    if (filter === 'needs') return !(chosen[r.id] ?? r.suggestion);
    return true;
  }), [preview, filter, ticked, chosen]);

  const toggle = (id: string) => setTicked(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const choose = (rowId: string, target: OldWizardTarget) => {
    setChosen(prev => ({ ...prev, [rowId]: target }));
    setTicked(prev => new Set(prev).add(rowId));
  };

  const pairs = (preview?.rows ?? [])
    .filter(r => ticked.has(r.id))
    .map(r => ({ sourceId: r.id, targetId: targetOf(r)?.id }))
    .filter((p): p is { sourceId: string; targetId: string } => !!p.targetId);

  const runMerge = async () => {
    if (pairs.length === 0) return;
    if (!await ask({
      title: `Merge ${pairs.length} old Wizard row${pairs.length === 1 ? '' : 's'} into the games shown?`,
      message: 'Scores, ratings, My Tables and room links move to each survivor. This cannot be undone.',
      confirmLabel: 'Merge',
    })) return;
    setMerging(true);
    setError(null);
    try {
      const res = await api.post<MergeResult>('/admin/catalogue/old-wizard-rows/merge', { pairs });
      setResult(res);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Merge failed');
    } finally {
      setMerging(false);
    }
  };

  return (
    <Panel wide title="Old Wizard Rows">
      {confirmDialog}
      <p className="mt-0 mb-3 max-w-[90ch] text-sm text-muted">
        Rows the old Wizard README import created, with no VPS id. Most are a second copy of a VPS game
        under the README's spelling. Merging moves each row's scores, ratings, My Tables entries and room links
        onto the game shown and keeps the old name as a search alias. The old row's Wizard tags and dead
        download link are not copied. Pre-ticked: the same Wizard folder, or the same name with the same maker and year.
        "On the Wizard" marks a game Legends Unchained's Wizard installs today.
      </p>
      <div className="flex items-center gap-3 flex-wrap mb-3">
        <Button variant="secondary" size="sm" onClick={load} disabled={loading || merging}>
          <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : ''} />
          {preview ? 'Reload' : 'Find old Wizard rows'}
        </Button>
        {preview && (
          <span className="text-sm text-muted">
            {preview.summary.total} rows · {preview.summary.suggested} with a suggested game · {preview.summary.ambiguous} with
            several candidates · {preview.summary.none} with none
          </span>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-0 mb-3 text-sm ink-danger">{error}</p>
      )}

      {result && (
        <div className="mb-3 rounded bg-raised/60 px-3 py-3 text-sm" role="status">
          <div className="font-medium text-primary">
            Merged {result.merged.length} row{result.merged.length === 1 ? '' : 's'}
            {result.failed.length > 0 && `, ${result.failed.length} refused`}.
          </div>
          {result.failed.length > 0 && (
            <ul className="mt-1 mb-0 list-none space-y-0.5 p-0 text-[13px] text-muted">
              {result.failed.map(f => <li key={f.sourceId}>{f.error}</li>)}
            </ul>
          )}
          {result.merged.length > 0 && (
            <div className="mt-1 text-[13px] text-muted">
              Room games still named the old way are listed under Game Names, which renames them room by room.
            </div>
          )}
        </div>
      )}

      {preview && preview.rows.length === 0 && (
        <p className="m-0 text-sm text-muted">No old Wizard rows are left.</p>
      )}

      {preview && preview.rows.length > 0 && (
        <>
          <div className="flex items-center gap-2 flex-wrap mb-3" role="group" aria-label="Show">
            {([
              ['all', `All (${preview.rows.length})`],
              ['ticked', `Ticked (${ticked.size})`],
              ['unticked', 'Suggested, not ticked'],
              ['needs', 'Needs a game'],
            ] as Array<[Filter, string]>).map(([f, label]) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                aria-pressed={filter === f}
                className={chipClass(filter === f)}
              >
                {label}
              </button>
            ))}
            <Button variant="danger" size="sm" onClick={runMerge} disabled={merging || pairs.length === 0} className="sm:ml-auto">
              <GitMerge size={13} aria-hidden="true" />
              {merging ? 'Merging…' : `Merge ${pairs.length} ticked`}
            </Button>
          </div>

          <ul className="m-0 list-none space-y-2 p-0" aria-label="Old Wizard rows">
            {visible.map(r => (
              <OldRow
                key={r.id}
                row={r}
                target={targetOf(r)}
                chosenByYou={!!chosen[r.id]}
                ticked={ticked.has(r.id)}
                onToggle={() => toggle(r.id)}
                onChoose={t => choose(r.id, t)}
              />
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}

function OldRow({ row, target, chosenByYou, ticked, onToggle, onChoose }: {
  row: OldWizardRowPlan;
  target: OldWizardTarget | null;
  chosenByYou: boolean;
  ticked: boolean;
  onToggle: () => void;
  onChoose: (t: OldWizardTarget) => void;
}) {
  const [searching, setSearching] = useState(false);
  const s = row.suggestion;
  const warnings: string[] = [];
  if (!chosenByYou && s) {
    if (s.disagreements.includes('maker')) warnings.push('The makers differ');
    if (s.disagreements.includes('year')) warnings.push('The years differ');
  }
  const conflict = !chosenByYou ? s?.conflict ?? null : null;

  return (
    <li className="rounded bg-raised/60 px-3 py-3">
      <div className="flex flex-col items-stretch gap-3 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-1 items-start gap-1">
        <label className="-mt-2.5 -ml-3 grid h-11 w-11 shrink-0 cursor-pointer place-items-center">
          <input
            type="checkbox"
            checked={ticked}
            disabled={!target}
            onChange={onToggle}
            aria-label={`Merge ${row.name}`}
          />
        </label>
        <div className="min-w-0 flex-1">
          <div className="font-medium text-primary wrap-anywhere">{row.name}</div>
          <div className="text-[13px] text-muted wrap-anywhere">
            {makerYear(row)}{row.folder ? ` · folder ${row.folder}` : ''}{row.status !== 'approved' ? ` · ${row.status}` : ''}
          </div>
          <div className="text-[13px] text-muted">{holdings(row.counts)}</div>
        </div>
        </div>
        <ArrowRight size={16} className="mt-1 hidden shrink-0 text-muted lg:block" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          {target ? (
            <>
              <div className="font-medium text-primary wrap-anywhere">{target.name}</div>
              <div className="text-[13px] text-muted">
                {makerYear(target)}{target.vps_id ? ` · VPS ${target.vps_id}` : ' · no VPS id'}
              </div>
              <WizardMark target={target} oldFolder={row.folder} showFolders />
              <div className="text-[13px] text-neon-cyan">{chosenByYou ? 'Chosen by you' : s ? TIER_LABEL[s.tier] : ''}</div>
            </>
          ) : row.alternatives.length > 0 ? (
            <div className="text-[13px] text-muted">
              <div className="mb-1">Several games fit. Pick one:</div>
              <div className="grid gap-1.5">
                {row.alternatives.map(a => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onChoose(a)}
                    className={answerClass}
                  >
                    <span className="text-primary">{a.name} ({makerYear(a)})</span> <WizardMark target={a} oldFolder={row.folder} />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="text-[13px] text-muted">No matching game found. Search for one.</div>
          )}
          {warnings.length > 0 && (
            <div className="mt-1 flex items-start gap-1.5 text-[13px] text-neon-amber">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" /> {warnings.join('; ')}. Check before ticking.
            </div>
          )}
          {conflict && (
            <div className="mt-1 flex items-start gap-1.5 text-[13px] ink-danger">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" /> {conflict}
            </div>
          )}
          <button
            type="button"
            onClick={() => setSearching(v => !v)}
            aria-expanded={searching}
            className={`mt-1 ${textButtonClass}`}
          >
            <Search size={13} aria-hidden="true" /> {searching ? 'Close search' : 'Choose another game'}
          </button>
          {searching && (
            <TargetSearch
              initial={row.name}
              oldFolder={row.folder}
              onPick={t => { onChoose(t); setSearching(false); }}
            />
          )}
        </div>
      </div>
    </li>
  );
}

function TargetSearch({ initial, oldFolder, onPick }: {
  initial: string;
  oldFolder: string | null;
  onPick: (t: OldWizardTarget) => void;
}) {
  const id = useId();
  const [q, setQ] = useState(initial.replace(/\s*[-,(].*$/, ''));
  const [found, setFound] = useState<OldWizardTarget[] | null>(null);
  // A term too short to search shows no list (the last answer is kept, unshown).
  const hits = q.trim().length >= 2 ? found : null;

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    let live = true;
    const t = setTimeout(() => {
      api.get<{ games: OldWizardTarget[] }>(`/admin/catalogue/old-wizard-rows/targets?q=${encodeURIComponent(term)}`)
        .then(res => { if (live) setFound(res.games); })
        .catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);

  return (
    <div className="mt-2">
      <SearchInput
        id={id}
        label="Game to keep"
        placeholder="Search the catalogue"
        value={q}
        onChange={e => setQ(e.target.value)}
      />
      {hits && hits.length === 0 && <p className="mt-2 mb-0 text-[13px] text-muted">No catalogue game matches.</p>}
      {hits && hits.length > 0 && (
        <ul className="mt-2 mb-0 list-none space-y-1.5 p-0">
          {hits.map(h => (
            <li key={h.id}>
              <button
                type="button"
                onClick={() => onPick(h)}
                className={answerClass}
              >
                <span className="text-primary">{h.name}</span>
                <span> · {makerYear(h)}{h.vps_id ? ` · VPS ${h.vps_id}` : ' · no VPS id'}</span>
                {' '}<WizardMark target={h} oldFolder={oldFolder} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
