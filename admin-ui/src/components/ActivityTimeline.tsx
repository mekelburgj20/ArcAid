import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../lib/api';
import { getSocket } from '../lib/websocket';
import { useLiveRefresh } from '../hooks/useLiveRefresh';
import {
  ACTIVITY_CATEGORIES, ACTIVITY_FILTER_KEYS, activityQueryString, formatActivityTime,
  formatActivityTimeExact, formatChangeValue,
  type ActivityChange, type ActivityPage, type ActivityRow,
} from '../lib/activityLog';
import { chipClass } from '../lib/chipClass';
import Panel from './parts/Panel';
import Button from './parts/Button';
import { Select, TextInput } from './parts/Field';
import { SkeletonRows } from './parts/Skeleton';
import { useToast } from './Toast';

/**
 * G14 (v2.227.0, ADR 0037) - the activity timeline. One component for the
 * room admin (one room) and the super-admin (every room + room-less/server
 * rows). Filters live in the URL query string so a filtered view is a
 * shareable link; the server applies them (dates in the room timezone).
 * Names arrive already resolved through the label chain; this page never
 * renders a raw id.
 *
 * G15 (v2.228.0): every row opens an inline details panel (the server's
 * curated `detail`: facts by event type, an admin edit's changed keys with
 * before/after values, a secret as "changed"). The super-admin also gets the
 * row's raw JSON, collapsed.
 */

interface Meta {
  tournaments: Array<{ id: string; name: string }>;
  rooms?: Array<{ id: string; name: string }>;
  timezone: string;
}

export default function ActivityTimeline({ mode, roomId }: { mode: 'room' | 'super'; roomId?: string }) {
  const [params, setParams] = useSearchParams();
  const { toast } = useToast();
  const base = mode === 'room' ? `/rooms/${roomId}/admin/activity` : '/admin/activity';
  const filterKey = activityQueryString(params);
  const [page, setPage] = useState<ActivityPage | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);

  const selectedRoom = params.get('room') ?? '';
  useEffect(() => {
    const metaPath = mode === 'room'
      ? `${base}/meta`
      : `${base}/meta${selectedRoom ? `?room=${encodeURIComponent(selectedRoom)}` : ''}`;
    api.get<Meta>(metaPath).then(setMeta).catch(() => setMeta(null));
  }, [base, mode, selectedRoom]);

  // Page 1 for the current filters. Only the newest request may write state.
  const requestSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++requestSeq.current;
    const key = `${base}${filterKey}`;
    return api.get<ActivityPage>(key)
      .then((next) => {
        if (seq !== requestSeq.current) return;
        setPage(next);
        setError(null);
      })
      .catch((err: unknown) => {
        if (seq !== requestSeq.current) return;
        setError(err instanceof Error ? err.message : 'Could not load the activity log');
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoadedKey(key);
      });
  }, [base, filterKey]);

  useEffect(() => {
    load();
  }, [load]);
  const loading = loadedKey !== `${base}${filterKey}`;

  // Live: the room channel pings `activity:new` (no content); reload page 1.
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; });
  useEffect(() => {
    if (mode !== 'room' || !roomId) return;
    const socket = getSocket();
    const join = () => socket.emit('join:room', roomId);
    join();
    const onNew = () => { void loadRef.current(); };
    socket.on('connect', join);
    socket.on('activity:new', onNew);
    return () => {
      socket.off('connect', join);
      socket.off('activity:new', onNew);
    };
  }, [mode, roomId]);
  useLiveRefresh(() => { void loadRef.current(); }, { intervalMs: mode === 'super' ? 30_000 : 60_000 });

  const rows = page?.rows ?? [];
  const loadMore = async () => {
    if (page?.nextBefore == null) return;
    setLoadingMore(true);
    try {
      const more = await api.get<ActivityPage>(`${base}${activityQueryString(params, { before: String(page.nextBefore) })}`);
      setPage(prev => prev ? { ...prev, rows: [...prev.rows, ...more.rows], nextBefore: more.nextBefore } : more);
    } catch { toast('Could not load older activity. Try again.', 'error'); }
    setLoadingMore(false);
  };

  const setFilter = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(updates)) {
      if (v) next.set(k, v); else next.delete(k);
    }
    setParams(next);
  };

  const categories = (params.get('category') ?? '').split(',').filter(Boolean);
  const toggleCategory = (key: string) => {
    const set = new Set(categories);
    if (set.has(key)) set.delete(key); else set.add(key);
    setFilter({ category: [...set].join(',') });
  };
  const problemsOnly = params.get('problems') === '1';
  const anyFilter = ACTIVITY_FILTER_KEYS.some(k => params.get(k));

  const downloadCsv = async () => {
    try {
      await api.download(`${base}.csv${filterKey}`, 'activity.csv');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Download failed', 'error');
    }
  };

  const failures = page?.writeFailures;
  const timezone = page?.timezone ?? meta?.timezone ?? '';

  return (
    <div className="grid gap-5">
      {mode === 'super' && failures && failures.count > 0 && (
        <p className="flex items-start gap-2 rounded bg-raised/60 p-3 text-sm text-neon-amber">
          <AlertTriangle size={16} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 wrap-anywhere">
            {failures.count} activity-log write{failures.count === 1 ? '' : 's'} failed since the server started.
            {failures.last ? ` Last: ${failures.last}` : ''}
          </span>
        </p>
      )}

      <Panel title="Filters">
        {/* Keyed by the URL filters so the text boxes reset to them on back/forward. */}
        <TextFilters key={filterKey} params={params} onApply={setFilter}>
          {mode === 'super' && (
            <Select id="activity-room" label="Room" value={selectedRoom} onChange={e => setFilter({ room: e.target.value, tournament: null })}>
              <option value="">All rooms</option>
              <option value="none">No room (server / Global)</option>
              {(meta?.rooms ?? []).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
            </Select>
          )}
          {(mode === 'room' || (selectedRoom && selectedRoom !== 'none')) && (
            <Select id="activity-tournament" label="Tournament" value={params.get('tournament') ?? ''} onChange={e => setFilter({ tournament: e.target.value })}>
              <option value="">All tournaments</option>
              {(meta?.tournaments ?? []).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
          )}
        </TextFilters>

        <div role="group" aria-label="Kinds of activity" className="mt-5 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setFilter({ problems: problemsOnly ? null : '1' })} className={chipClass(problemsOnly)} aria-pressed={problemsOnly}>
            Problems only
          </button>
          {ACTIVITY_CATEGORIES.map(c => (
            <button type="button" key={c.key} onClick={() => toggleCategory(c.key)} className={chipClass(categories.includes(c.key))} aria-pressed={categories.includes(c.key)}>
              {c.label}
            </button>
          ))}
        </div>
      </Panel>

      <Panel title="Activity">
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="xs" onClick={() => void load()}>Refresh</Button>
            <Button variant="secondary" size="xs" onClick={() => void downloadCsv()}>Download CSV</Button>
            {anyFilter && <Button variant="secondary" size="xs" onClick={() => setParams(new URLSearchParams())}>Clear filters</Button>}
          </div>
          {timezone && (
            <span className="text-[13px] text-muted">
              {mode === 'super'
                ? `Dates and times use each row's room timezone (rows with no room: ${timezone.replace(/_/g, ' ')})`
                : `Dates and times in ${timezone.replace(/_/g, ' ')}`}
            </span>
          )}
        </div>
        {error && <p className="mb-4 text-sm ink-danger" role="alert">{error}</p>}
        {loading && !page ? (
          <SkeletonRows count={8} label="Loading activity" />
        ) : rows.length === 0 ? (
          !error && <p className="text-sm text-muted">{anyFilter ? 'Nothing matches these filters.' : 'No activity recorded yet.'}</p>
        ) : (
          <ul className={`m-0 list-none space-y-2 p-0 ${loading ? 'opacity-60' : ''}`} aria-label="Activity">
            {rows.map(r => <ActivityItem key={r.id} row={r} showRoom={mode === 'super'} />)}
          </ul>
        )}
        {page?.nextBefore != null && rows.length > 0 && (
          <div className="mt-4 flex justify-center">
            <Button variant="secondary" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? 'Loading...' : 'Load older'}</Button>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** The free-text and date filters: edited locally, applied on submit (no refetch per keystroke). */
function TextFilters({ params, onApply, children }: {
  params: URLSearchParams;
  onApply: (updates: Record<string, string | null>) => void;
  children?: ReactNode;
}) {
  const [draft, setDraft] = useState({
    player: params.get('player') ?? '', game: params.get('game') ?? '', q: params.get('q') ?? '',
    from: params.get('from') ?? '', to: params.get('to') ?? '',
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onApply({ player: draft.player.trim(), game: draft.game.trim(), q: draft.q.trim(), from: draft.from, to: draft.to });
  };
  return (
    <form onSubmit={submit}>
      <div className="grid gap-x-6 gap-y-5 sm:grid-cols-2 xl:grid-cols-3">
        <TextInput id="activity-player" label="Player" value={draft.player} placeholder="Name or alias"
          onChange={e => setDraft(d => ({ ...d, player: e.target.value }))} />
        <TextInput id="activity-game" label="Game or table" value={draft.game} placeholder="e.g. Twilight Zone"
          onChange={e => setDraft(d => ({ ...d, game: e.target.value }))} />
        <TextInput id="activity-keyword" label="Keyword" value={draft.q} placeholder="Search the log"
          onChange={e => setDraft(d => ({ ...d, q: e.target.value }))} />
        {children}
        <TextInput id="activity-from" label="From" type="date" value={draft.from}
          onChange={e => setDraft(d => ({ ...d, from: e.target.value }))} />
        <TextInput id="activity-to" label="To" type="date" value={draft.to}
          onChange={e => setDraft(d => ({ ...d, to: e.target.value }))} />
      </div>
      <Button type="submit" size="sm" className="mt-5">Apply</Button>
    </form>
  );
}

function ActivityItem({ row, showRoom }: { row: ActivityRow; showRoom: boolean }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const cat = ACTIVITY_CATEGORIES.find(c => c.key === row.category);
  const problem = row.severity === 'problem';
  const context = [row.tournament_name, row.game_name && row.game_name !== row.table_name ? row.game_name : null, row.table_name]
    .filter((v): v is string => !!v);
  // Admin rows name the admin in their summary already.
  const actorInSummary = row.category === 'admin' && !!row.actor && row.summary.startsWith(row.actor);
  return (
    <li className={`min-w-0 rounded bg-raised/60 px-3 py-3 ${problem ? 'border-l-2 border-l-neon-coral' : ''}`}>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-controls={panelId}
        className="part-focus flex w-full cursor-pointer flex-col gap-1 rounded border-0 bg-transparent p-0 text-left lg:flex-row lg:items-start lg:gap-3">
        {/* A minimum width, never a fixed one: the time is in the viewer's
            locale, so a long time + "Tournament" grows the column instead of
            spilling over the summary. */}
        <span className="flex items-center gap-2 lg:min-w-[15rem] flex-shrink-0">
          {open
            ? <ChevronDown size={14} className="text-muted flex-shrink-0" aria-hidden="true" />
            : <ChevronRight size={14} className="text-muted flex-shrink-0" aria-hidden="true" />}
          <span className="text-[13px] text-muted whitespace-nowrap lg:min-w-[6.5rem]">{formatActivityTime(row.created_at, row.tz)}</span>
          <span className={`text-xs font-bold uppercase tracking-wider whitespace-nowrap px-2 py-0.5 rounded border ${cat?.color ?? 'text-muted border-border bg-raised'}`}>
            {cat?.label ?? row.category}
          </span>
        </span>
        <span className="min-w-0 flex-1 space-y-1 block">
          <span className="block text-sm text-primary wrap-anywhere">
            {problem && <AlertTriangle size={14} className="inline mr-1 -mt-0.5 text-neon-coral" aria-label="Problem" />}
            {row.player && <span className="font-semibold">{row.player}: </span>}
            {row.summary}
          </span>
          {row.reasons.length > 0 && (
            <span className="block text-[13px] text-muted space-y-0.5">
              {row.reasons.map((reason, i) => <span key={i} className="block break-words">- {reason}</span>)}
            </span>
          )}
          <span className="block text-[13px] text-muted wrap-anywhere">
            {[
              showRoom ? (row.room_name ?? 'No room') : null,
              ...context,
              row.round_time,
              row.device,
              row.actor && !actorInSummary ? `by ${row.actor}` : null,
            ].filter(Boolean).join(' · ')}
          </span>
        </span>
      </button>
      {open && <ActivityDetailPanel id={panelId} row={row} showRoom={showRoom} />}
    </li>
  );
}

const factLabel = 'text-[13px] text-muted';
const factValue = 'm-0 text-sm text-primary wrap-anywhere min-w-0';

function ActivityDetailPanel({ id, row, showRoom }: { id: string; row: ActivityRow; showRoom: boolean }) {
  const detail = row.detail;
  const who = [
    row.actor ? { label: row.category === 'admin' ? 'Admin' : 'Done by', value: row.actor } : null,
    row.player ? { label: 'Player', value: row.player } : null,
  ].filter((v): v is { label: string; value: string } => !!v);
  return (
    <div id={id} role="region" aria-label="Activity details"
      className="mt-3 border-t border-border/60 pt-3 space-y-3 lg:ml-[15.75rem]">
      <dl className="grid grid-cols-1 sm:grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1">
        <dt className={factLabel}>When</dt>
        <dd className={factValue}>{formatActivityTimeExact(row.created_at, row.tz)}</dd>
        {showRoom && (<>
          <dt className={factLabel}>Room</dt>
          <dd className={factValue}>{row.room_name ?? 'No room'}</dd>
        </>)}
        {who.map(w => (
          <div key={w.label} className="contents">
            <dt className={factLabel}>{w.label}</dt>
            <dd className={factValue}>{w.value}</dd>
          </div>
        ))}
        {(detail?.facts ?? []).map((f, i) => (
          <div key={`${f.label}-${i}`} className="contents">
            <dt className={factLabel}>{f.label}</dt>
            <dd className={factValue}>{f.time ? formatActivityTimeExact(f.value, row.tz) : f.value}</dd>
          </div>
        ))}
      </dl>

      {detail?.changes && detail.changes.length > 0 && <ChangeTable changes={detail.changes} />}

      {detail?.recordedKeys && detail.recordedKeys.length > 0 && (
        <div className="space-y-1">
          <p className={factLabel}>Settings saved</p>
          <ul className="flex flex-wrap gap-1.5">
            {detail.recordedKeys.map((k, i) => (
              <li key={`${k}-${i}`} className="text-[13px] text-primary bg-raised rounded px-2 py-0.5 wrap-anywhere max-w-full">{k}</li>
            ))}
          </ul>
        </div>
      )}

      {(detail?.notes ?? []).map((n, i) => <p key={i} className="text-[13px] text-muted wrap-anywhere">{n}</p>)}

      {row.details && (
        <details className="text-[13px]">
          <summary className="part-focus cursor-pointer text-muted">Raw (super-admin)</summary>
          <pre className="mt-1 whitespace-pre-wrap break-all text-muted">{JSON.stringify(row.details, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}

function ChangeValue({ value }: { value: string | null | undefined }) {
  if (value == null) return <span className="text-muted">(not set)</span>;
  return <pre className="whitespace-pre-wrap wrap-anywhere font-mono text-[13px] text-primary m-0">{formatChangeValue(value)}</pre>;
}

function ChangeTable({ changes }: { changes: ActivityChange[] }) {
  return (
    <table className="w-full table-fixed text-left border-collapse">
      <caption className="sr-only">What changed</caption>
      <thead>
        <tr className="text-[13px] text-muted">
          <th scope="col" className="font-normal pb-1 pr-2 w-1/4">Changed</th>
          <th scope="col" className="font-normal pb-1 pr-2">Before</th>
          <th scope="col" className="font-normal pb-1">After</th>
        </tr>
      </thead>
      <tbody>
        {changes.map(c => (
          <tr key={c.key} className="align-top border-t border-border/30">
            <th scope="row" className="text-sm font-semibold text-primary py-1 pr-2 wrap-anywhere">{c.label}</th>
            {c.secret ? (
              <td colSpan={2} className="text-sm text-muted py-1">Changed (secret; values are never recorded)</td>
            ) : (<>
              <td className="py-1 pr-2 min-w-0"><ChangeValue value={c.from} /></td>
              <td className="py-1 min-w-0"><ChangeValue value={c.to} /></td>
            </>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
