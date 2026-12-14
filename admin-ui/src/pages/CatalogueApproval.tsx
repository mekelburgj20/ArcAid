import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { catalogueImageFor } from '../lib/catalogueImage';
import { CATALOGUE_TYPES, CATALOGUE_TYPE_LABELS } from '../lib/catalogueType';
import { parseServerDate } from '../lib/format';
import type { SameNameGame } from '../lib/sameName';
import { describeGame, errorText } from '../components/addGame/types';
import EditCatalogueGameModal from '../components/EditCatalogueGameModal';
import Button from '../components/parts/Button';
import Dialog from '../components/parts/Dialog';
import EmptyState from '../components/parts/EmptyState';
import { SearchInput, Select, TextArea } from '../components/parts/Field';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import { SkeletonRows } from '../components/parts/Skeleton';
import SameNameNote from '../components/SameNameNote';
import { useToast } from '../components/Toast';

/**
 * Super Admin -> Approvals: the catalogue games waiting for a yes. Pinball
 * tables and CSV rows a room sent, and IGDB's bulk import, which can be
 * thousands. Approve, edit, merge into an approved game, or turn down; a
 * room's own library entry stays through all four.
 *
 * C20.2.2: approve many at once (tick them, or the ones shown), a page at a
 * time with a search, the picture, and a note where another game has the same
 * name. Nothing here stops an approval: the notes are there to read.
 */

interface PendingRow {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  type: string;
  platforms: string[];
  imported_from: string | null;
  image_url: string | null;
  local_image_path: string | null;
  wheel_image_path: string | null;
  waiting_since: string;
  room: { name: string; slug: string } | null;
  sent_by: string | null;
  same_name: SameNameGame[];
}

interface Page { data: PendingRow[]; total: number; nextCursor: string | null }
interface ApproveAnswer {
  approved: Array<{ id: string; name: string }>;
  failed: Array<{ id: string; name: string | null; error: string }>;
}
interface MergeTarget { id: string; name: string; manufacturer?: string | null; year?: number | null; type: string }

const PAGE_SIZE = 50;
/** The server's `APPROVE_MAX`. */
const MOST_AT_ONCE = 200;
const SOURCE_NAME: Record<string, string> = { igdb: 'IGDB', opdb: 'OPDB', vps: 'VPS', wizard: 'the VPXS Wizard', atgames: 'AtGames', ra: 'RetroAchievements' };

const count = (n: number, one = 'game', many = 'games') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export default function CatalogueApproval() {
  const { toast } = useToast();
  const [filters, setFilters] = useState({ q: '', type: '', from: '' });
  const [reloads, setReloads] = useState(0);
  /** The list on screen and the query (with its reload) it answers. */
  const [page, setPage] = useState<(Page & { key: string }) | null>(null);
  const [answered, setAnswered] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<ApproveAnswer['failed']>([]);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<PendingRow | null>(null);
  const [rejecting, setRejecting] = useState<PendingRow | null>(null);
  const [merging, setMerging] = useState<PendingRow | null>(null);

  const query = (cursor?: string | null) => {
    const p = new URLSearchParams({ limit: String(PAGE_SIZE) });
    for (const [k, v] of Object.entries({ q: filters.q.trim(), type: filters.type, from: filters.from, cursor: cursor ?? '' })) if (v) p.set(k, v);
    return `/admin/catalogue/pending?${p}`;
  };
  const first = query();
  const key = `${reloads} ${first}`;
  const loading = answered !== key;

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api.get<Page>(first)
        .then(res => { if (live) { setPage({ ...res, key }); setError(null); } })
        .catch(err => { if (live) setError(errorText(err, 'The list could not be loaded.')); })
        .finally(() => { if (live) setAnswered(key); });
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [first, key]);

  const reload = () => { setSelected(new Set()); setFailed([]); setReloads(n => n + 1); };
  // Another list: what was ticked on the last one would be approved unseen.
  const filter = (patch: Partial<typeof filters>) => { setSelected(new Set()); setFilters(prev => ({ ...prev, ...patch })); };

  const more = async () => {
    if (!page?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await api.get<Page>(query(page.nextCursor));
      setPage(prev => {
        // The search changed while this page was on its way.
        if (!prev || prev.key !== page.key) return prev;
        const have = new Set(prev.data.map(r => r.id));
        return { ...next, key: prev.key, data: [...prev.data, ...next.data.filter(r => !have.has(r.id))] };
      });
    } catch (err) {
      toast(errorText(err, 'The next games could not be loaded.'), 'error');
    } finally {
      setLoadingMore(false);
    }
  };

  /** Takes decided games off the list; asks for the next page when that empties it. */
  const settle = (ids: string[]) => {
    const gone = new Set(ids);
    setSelected(prev => new Set([...prev].filter(id => !gone.has(id))));
    setPage(prev => {
      if (!prev) return prev;
      const data = prev.data.filter(r => !gone.has(r.id));
      return { ...prev, data, total: Math.max(0, prev.total - (prev.data.length - data.length)) };
    });
    if (page?.nextCursor && page.data.every(r => gone.has(r.id))) setReloads(n => n + 1);
  };

  const working = async (ids: string[], run: () => Promise<void>, fallback: string) => {
    setBusy(prev => new Set([...prev, ...ids]));
    try {
      await run();
    } catch (err) {
      toast(errorText(err, fallback), 'error');
    } finally {
      setBusy(prev => new Set([...prev].filter(id => !ids.includes(id))));
    }
  };

  const approveOne = (row: PendingRow) => working([row.id], async () => {
    await api.post(`/admin/catalogue/pending/${encodeURIComponent(row.id)}/approve`, {});
    toast(`Approved "${row.name}"`, 'success');
    settle([row.id]);
  }, 'The game could not be approved.');

  const approveSelected = () => {
    const ids = [...selected];
    return working(ids, async () => {
      setFailed([]);
      const res = await api.post<ApproveAnswer>('/admin/catalogue/pending/approve', { ids });
      if (res.approved.length > 0) toast(`Approved ${count(res.approved.length)}`, 'success');
      setFailed(res.failed);
      settle(res.approved.map(g => g.id));
    }, 'The games could not be approved.');
  };

  const rows = page?.data ?? [];
  const full = selected.size >= MOST_AT_ONCE;
  const shown = rows.slice(0, MOST_AT_ONCE);
  const allShown = shown.length > 0 && shown.every(r => selected.has(r.id));
  const sharing = rows.filter(r => selected.has(r.id) && r.same_name.length > 0).length;
  const filtered = !!(filters.q.trim() || filters.type || filters.from);

  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <PageShell>
      <PageTitle
        title="Catalogue approvals"
        sub="Pinball tables rooms sent, and games IGDB brought in."
        actions={<Button variant="secondary" onClick={reload} disabled={loading}>Refresh</Button>}
      />

      <div className="grid grid-cols-1 mt-5 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-4 mb-4">
        <SearchInput id="approvals-search" label="Search" value={filters.q} onChange={e => filter({ q: e.target.value })} />
        <Select id="approvals-type" label="Type" value={filters.type} onChange={e => filter({ type: e.target.value })}>
          <option value="">All types</option>
          {CATALOGUE_TYPES.map(t => <option key={t} value={t}>{CATALOGUE_TYPE_LABELS[t]}</option>)}
        </Select>
        <Select id="approvals-from" label="Sent by" value={filters.from} onChange={e => filter({ from: e.target.value })}>
          <option value="">Anyone</option>
          <option value="rooms">Rooms</option>
          <option value="imports">Imports</option>
        </Select>
      </div>

      {error && <p role="alert" className="text-sm ink-danger mb-4">{error}</p>}
      {failed.length > 0 && (
        <div role="alert" className="part-panel mb-4" data-testid="approve-failed">
          <p className="text-sm text-primary font-medium m-0">{count(failed.length)} could not be approved</p>
          <ul className="mt-2 mb-3 space-y-1 text-sm text-muted list-disc pl-5">
            {failed.map(f => <li key={f.id}>{f.name ? `"${f.name}": ` : 'A game: '}{f.error}</li>)}
          </ul>
          <Button variant="secondary" size="sm" onClick={reload}>Load the list again</Button>
        </div>
      )}

      {page && rows.length > 0 && (
        <div className="sticky top-[calc(3.75rem+env(safe-area-inset-top,0px))] md:top-0 z-10 flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 mb-2 bg-deep border-b border-border" role="group" aria-label="Approve many">
          <label className="inline-flex items-center gap-2.5 min-h-11 text-sm text-primary cursor-pointer">
            <input
              type="checkbox"
              checked={allShown}
              ref={el => { if (el) el.indeterminate = selected.size > 0 && !allShown; }}
              onChange={() => setSelected(allShown ? new Set() : new Set(shown.map(r => r.id)))}
            />
            {rows.length > MOST_AT_ONCE ? `Select the first ${MOST_AT_ONCE}` : `Select all ${rows.length} shown`}
          </label>
          <span className="text-sm text-muted" data-testid="approvals-count">
            {selected.size > 0 ? `${selected.size} selected${full ? ', the most one go takes' : ''}` : `${rows.length.toLocaleString()} of ${count(page.total)} shown`}
          </span>
          {sharing > 0 && <span className="text-sm text-primary" data-testid="selected-same-name">{sharing === 1 ? '1 shares its name' : `${sharing} share their name`} with another game</span>}
          <Button className="ml-auto" disabled={selected.size === 0 || busy.size > 0} onClick={() => void approveSelected()}>
            {selected.size > 0 ? `Approve ${count(selected.size)}` : 'Approve selected'}
          </Button>
        </div>
      )}

      {loading && rows.length === 0 ? <SkeletonRows count={5} label="Loading the games waiting" /> : page && rows.length === 0 && !page.nextCursor ? (
        <EmptyState title={filtered ? 'Nothing waiting matches' : 'Nothing is waiting'}>
          {filtered ? 'Try another name, or clear the filters.' : 'Pinball tables that rooms send, and games IGDB brings in, wait here for approval.'}
        </EmptyState>
      ) : (
        <ul className="list-none p-0 m-0" aria-label="Games waiting for approval" aria-busy={loading || undefined}>
          {rows.map(row => (
            <PendingItem
              key={row.id}
              row={row}
              ticked={selected.has(row.id)}
              tickable={selected.has(row.id) || !full}
              busy={busy.has(row.id)}
              onTick={() => toggle(row.id)}
              onApprove={() => void approveOne(row)}
              onEdit={() => setEditing(row)}
              onMerge={() => setMerging(row)}
              onReject={() => setRejecting(row)}
            />
          ))}
        </ul>
      )}

      {page?.nextCursor && !(loading && rows.length === 0) && (
        <div className="flex justify-center mt-5">
          <Button variant="secondary" onClick={() => void more()} disabled={loadingMore || loading}>
            {loadingMore ? 'Loading' : `Show more (${Math.max(0, page.total - rows.length).toLocaleString()} left)`}
          </Button>
        </div>
      )}

      {editing && (
        <EditCatalogueGameModal
          gameId={editing.id}
          name={editing.name}
          onClose={() => setEditing(null)}
          onSaved={() => { toast('Saved', 'success'); setEditing(null); reload(); }}
        />
      )}
      {rejecting && (
        <RejectDialog
          row={rejecting}
          onClose={() => setRejecting(null)}
          onReject={reason => working([rejecting.id], async () => {
            await api.post(`/admin/catalogue/pending/${encodeURIComponent(rejecting.id)}/reject`, { reason: reason || undefined });
            toast(`Turned down "${rejecting.name}"`, 'success');
            settle([rejecting.id]);
            setRejecting(null);
          }, 'The game could not be turned down.')}
        />
      )}
      {merging && (
        <MergeDialog
          row={merging}
          onClose={() => setMerging(null)}
          onMerge={target => working([merging.id], async () => {
            await api.post(`/admin/catalogue/pending/${encodeURIComponent(merging.id)}/merge_into/${encodeURIComponent(target.id)}`, {});
            toast(`Merged "${merging.name}" into "${target.name}"`, 'success');
            settle([merging.id]);
            setMerging(null);
          }, 'The games could not be merged.')}
        />
      )}
    </PageShell>
  );
}

function PendingItem({ row, ticked, tickable, busy, onTick, onApprove, onEdit, onMerge, onReject }: {
  row: PendingRow;
  ticked: boolean;
  tickable: boolean;
  busy: boolean;
  onTick: () => void;
  onApprove: () => void;
  onEdit: () => void;
  onMerge: () => void;
  onReject: () => void;
}) {
  const picture = catalogueImageFor(row);
  const since = parseServerDate(row.waiting_since)?.toLocaleDateString();
  const from = row.imported_from && row.imported_from !== 'manual' ? SOURCE_NAME[row.imported_from] ?? row.imported_from : null;
  return (
    <li className="flex items-start gap-3 py-3 border-b border-border/50" data-testid={`pending-${row.id}`}>
      <label className="shrink-0 inline-flex items-center justify-center w-8 min-h-11 cursor-pointer">
        <input type="checkbox" checked={ticked} disabled={!tickable || busy} onChange={onTick} aria-label={`Select ${row.name}`} />
      </label>
      {picture
        ? <img src={picture} alt="" loading="lazy" className="h-12 w-12 shrink-0 rounded object-cover border border-border" />
        : <span className="h-12 w-12 shrink-0 rounded border border-border bg-raised inline-flex items-center justify-center font-display text-muted" aria-hidden="true">{row.name.trim().charAt(0).toUpperCase()}</span>}
      <div className="min-w-0 flex-1 flex flex-col lg:flex-row lg:items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-medium text-primary break-words m-0">{row.name}</h2>
          <p className="text-sm text-muted m-0">{describeGame(row)}</p>
          <p className="text-sm text-muted m-0">
            {row.room ? (
              <>{row.sent_by ? `${row.sent_by} in ` : 'Sent by '}<Link to={`/${row.room.slug}/admin`} className="text-neon-cyan hover:underline">{row.room.name}</Link></>
            ) : row.sent_by ? `Sent by ${row.sent_by}` : from ? `From ${from}` : 'Sender not known'}
            {since ? `, ${since}` : ''}
          </p>
          <SameNameNote game={row} others={row.same_name} className="mt-1.5" />
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <Button size="sm" onClick={onApprove} disabled={busy} aria-label={`Approve ${row.name}`}>Approve</Button>
          <Button size="sm" variant="secondary" onClick={onEdit} disabled={busy} aria-label={`Edit ${row.name}`}>Edit</Button>
          <Button size="sm" variant="secondary" onClick={onMerge} disabled={busy} aria-label={`Merge ${row.name} into another game`}>Merge into</Button>
          <Button size="sm" variant="danger" onClick={onReject} disabled={busy} aria-label={`Turn down ${row.name}`}>Reject</Button>
        </div>
      </div>
    </li>
  );
}

function RejectDialog({ row, onClose, onReject }: { row: PendingRow; onClose: () => void; onReject: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={open => { if (!open && !busy) onClose(); }}
      sheet
      size="md"
      tone="red"
      label="Reject"
      title={`Turn down "${row.name}"?`}
      description="The catalogue keeps it as rejected and no player sees it. A room that sent it keeps its own library entry."
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={() => { setBusy(true); void onReject(reason.trim()).finally(() => setBusy(false)); }}>Reject</Button>
        </>
      )}
    >
      <TextArea id="reject-reason" label="Reason" optional hint="Kept in the audit log." value={reason} maxLength={500} onChange={e => setReason(e.target.value)} />
    </Dialog>
  );
}

function MergeDialog({ row, onClose, onMerge }: { row: PendingRow; onClose: () => void; onMerge: (target: MergeTarget) => Promise<void> }) {
  const [q, setQ] = useState(row.name);
  const [found, setFound] = useState<MergeTarget[] | null>(null);
  const [busy, setBusy] = useState(false);
  const term = q.trim();

  useEffect(() => {
    if (!term) return;
    let live = true;
    const t = setTimeout(() => {
      api.get<{ data: MergeTarget[] }>(`/admin/catalogue/games?search=${encodeURIComponent(term)}&status=approved&limit=10`)
        .then(res => { if (live) setFound(res.data ?? []); })
        .catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [term]);

  return (
    <Dialog
      open
      onOpenChange={open => { if (!open && !busy) onClose(); }}
      sheet
      size="md"
      tone="pink"
      label="Merge"
      title={`Merge "${row.name}" into`}
      description="Pick the approved game it really is. Room links move there and this entry goes away. This cannot be undone."
      footer={<Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>}
    >
      <SearchInput id="merge-search" label="Search the catalogue" value={q} onChange={e => setQ(e.target.value)} />
      {term && found && found.length === 0 && <p className="text-sm text-muted mt-3 mb-0">No approved game matches.</p>}
      {term && found && found.length > 0 && (
        <ul className="list-none p-0 mt-3 mb-0">
          {found.map(g => (
            <li key={g.id} className="flex items-center justify-between gap-3 py-2 border-b border-border/50">
              <span className="min-w-0">
                <span className="block text-sm text-primary break-words">{g.name}</span>
                <span className="block text-sm text-muted">{describeGame(g)}</span>
              </span>
              <Button size="sm" disabled={busy} aria-label={`Merge into ${g.name} (${describeGame(g)})`}
                onClick={() => { setBusy(true); void onMerge(g).finally(() => setBusy(false)); }}>
                Merge here
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
