import { useEffect, useRef, useState, useCallback, type ReactNode } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { api } from '../lib/api';
import { useConfirm } from '../hooks/useConfirm';
import { useToast } from '../components/Toast';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import type { JumpItem } from '../components/parts/JumpList';
import StatTiles from '../components/parts/StatTiles';
import { SkeletonRows, SkeletonTiles } from '../components/parts/Skeleton';
import { answerClass, chipClass, textButtonClass } from '../lib/chipClass';
import { getLegacyPlatformLabel } from '../lib/scoreProvenance';
import { catalogueTypeLabel } from '../lib/catalogueType';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { SearchInput, Select, TextInput } from '../components/parts/Field';
import RAGameSearch from '../components/RAGameSearch';
import EditCatalogueGameModal from '../components/EditCatalogueGameModal';
import { SameNameCheck } from '../components/SameNameNote';
import OldWizardRowsCard from '../components/OldWizardRowsCard';
import CatalogueHealthCard from '../components/CatalogueHealthCard';
import ReviewQueueCard from '../components/ReviewQueueCard';
import { RefreshCw, ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { parseServerDate } from '../lib/format';
import { nameOrId } from '../lib/nameOrId';
import AvailabilityChips from '../components/AvailabilityChips';
import WizardAliasesNote from '../components/WizardAliasesNote';

interface GlobalGame {
  id: string;
  name: string;
  display_name: string | null;
  manufacturer: string | null;
  year: number | null;
  type: string;
  subtype: string | null;
  platforms: string;
  themes: string;
  features: string;
  /** C10: edition names the Wizard holds for this game (a subset of `aliases`). */
  wizard_aliases?: string[];
  status: string;
  imported_from: string | null;
  /** v2.12.0: JSON array of additional source names absorbed via merge or
   *  cross-source upsert. Display alongside imported_from. */
  merged_from_sources: string | null;
  opdb_id: string | null;
  vps_id: string | null;
  igdb_id: number | null;
  external_url: string | null;
  /** v2.13.0: JSON array of structured download entries (format/url/version). */
  table_download_urls: string | null;
  local_image_path: string | null;
  created_at: string;
  /** RA on-demand import (§3). Already on the wire — `SELECT *`. */
  ra_id: number | null;
  score_eligibility: string | null;
  ra_leaderboard_count: number | null;
  /** AtGames importer (migration 148). Already on the wire — `SELECT *`. */
  atgames_id: number | null;
  /** Publishing studio of the digital table. NOT the manufacturer:
   *  FarSight publishes Gottlieb machines, Magic Pixel publishes Zaccaria,
   *  Zen publishes Williams — so both can be set and disagree, correctly. */
  studio: string | null;
}

interface SyncLog {
  id: string;
  source: string;
  /** running | success | partial | error | interrupted */
  status: string;
  records_imported: number;
  records_updated: number;
  records_skipped: number;
  errors: string | null;
  started_at: string;
  completed_at: string | null;
  /** igdb-import-hardening: live progress, present once migration 131 has run. */
  heartbeat_at?: string | null;
  pages_done?: number | null;
  records_fetched?: number | null;
  expected_total?: number | null;
  /** One human line beyond the counts (C11): "6 tables new on the Wizard since …". */
  summary?: string | null;
  /** The upstream data version the run consumed (C11). */
  source_version?: string | null;
}

/** Pages are 500 rows; the count endpoint gives us the denominator. */
const SYNC_PAGE_SIZE = 500;

function syncProgressLabel(log: SyncLog): string | null {
  if (log.status !== 'running') return null;
  const fetched = log.records_fetched ?? 0;
  const pagesDone = log.pages_done ?? 0;
  const expected = log.expected_total ?? null;
  if (!expected) {
    return pagesDone > 0 ? `page ${pagesDone} · ${fetched} fetched` : 'starting…';
  }
  const pagesTotal = Math.max(1, Math.ceil(expected / SYNC_PAGE_SIZE));
  const pct = Math.min(100, Math.round((fetched / expected) * 100));
  return `page ${pagesDone}/${pagesTotal} · ${fetched}/${expected} (${pct}%)`;
}

interface CatalogueCounts {
  total: number;
  approved: number;
  pending: number;
  rejected: number;
}

/**
 * Dedup audit — flags rows whose ipdb_url looks like a thematic reference
 * rather than a real-machine identity claim (virtual-only manufacturer /
 * missing manufacturer sharing an IPDB id with a real machine). See
 * isVirtualOnlyManufacturer doctrine, ADR 0014.
 */
interface DedupSuspect {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  ipdb_url: string | null;
  imported_from: string | null;
  platforms: string;
  status: string;
  created_at: string;
}

interface SharedIpdbGroupRow {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  status: string;
  imported_from: string | null;
}

interface SharedIpdbGroup {
  ipdbId: string;
  suggestedAction: string;
  rows: SharedIpdbGroupRow[];
}

interface DedupAuditResult {
  summary: { suspectCount: number; sharedGroupCount: number; scannedRows: number };
  suspects: DedupSuspect[];
  sharedIpdbGroups: SharedIpdbGroup[];
}

/** Response of POST /admin/catalogue/merge-ipdb-duplicates (v2.13.0 safe
 *  bulk-merge; surfaced on the Dedup Audit card as of v2.21.2). */
interface BulkMergeResult {
  dryRun: boolean;
  totalDupGroups: number;
  merged: number;
  skipped: number;
  log: Array<{
    ipdb: string;
    action: 'merged' | 'skipped';
    reason?: string;
    targetId?: string;
    sourceIds?: string[];
    rows: Array<{ id: string; name: string; manufacturer: string | null; year: number | null; imported_from: string | null }>;
  }>;
}

/** Report-a-problem (v2.25.0) — one row of GET /admin/catalogue/feedback. */
interface GameFeedbackItem {
  id: string;
  global_game_id: string;
  game_name: string;
  reporter_discord_id: string;
  field: string;
  current_value: string | null;
  suggested_value: string | null;
  note: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution: string | null;
  resolution_note: string | null;
  live_name: string | null;
  manufacturer: string | null;
  year: number | null;
  field_sources: string | null;
  ipdb_url: string | null;
  opdb_id: string | null;
  vps_id: string | null;
  /** v2.49.0 — resolved via user_profiles. */
  reporter_display_name: string | null;
  reporter_username: string | null;
}

const FEEDBACK_FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  manufacturer: 'Manufacturer',
  year: 'Year',
  platforms: 'Platforms',
  artwork: 'Artwork',
  duplicate: 'Duplicate game',
  not_score_eligible: 'Not score-based',
  other: 'Other',
};

/** Which source last wrote the disputed field ('{}' / unknown → null). */
function feedbackFieldSource(item: GameFeedbackItem): string | null {
  try {
    const fs = JSON.parse(item.field_sources || '{}');
    return typeof fs?.[item.field] === 'string' ? fs[item.field] : null;
  } catch {
    return null;
  }
}

const SOURCE_LABELS: Record<string, string> = {
  vps: 'VPS',
  opdb: 'OPDB',
  igdb: 'IGDB',
  wizard: 'Wizard',
  'steam-pinball': 'Steam Pinball',
  'fx-vr': 'FX VR',
  'fx-classic-vr': 'FX Classic VR',
  'atgames': 'AtGames',
  ra: 'RetroAchievements',
  mame: 'Arcade list (MAME)',
  super_admin: 'set by a super admin',
  // RA is the one source whose route slug and sync_logs key differ
  // (`sync-ra-masterlist` vs `ra_masterlist`), so BOTH spellings are mapped:
  // the button resolves through the first, the status card through the second.
  'ra-masterlist': 'RA Master List',
  ra_masterlist: 'RA Master List',
};

/**
 * Button key → the `sync_logs.source` the run will actually write. Identity for
 * every source but RA, whose route is `sync-ra-masterlist` while its log key is
 * `ra_masterlist` (`RAMasterListService.RA_SYNC_SOURCE`). Without this the
 * completion poll below would wait forever on a row that never appears.
 */
const SYNC_LOG_SOURCE: Record<string, string> = {
  'ra-masterlist': 'ra_masterlist',
};

/** Muted, admin-only reading of the RA score-eligibility verdict (§5). */
const ELIGIBILITY_HINTS: Record<string, string> = {
  novelty: "RA boards suggest this isn't high-score-based",
  time: 'RA boards suggest this is time-based, not high-score-based',
};

/** How a sync ended, in words. "Stopped early" is a run whose process died: nothing went wrong with the data. */
const SYNC_STATUS: Record<string, { label: string; ink: string }> = {
  success: { label: 'Done', ink: 'text-neon-green' },
  error: { label: 'Failed', ink: 'ink-danger' },
  partial: { label: 'Partly done', ink: 'text-neon-amber' },
  running: { label: 'Running', ink: 'text-neon-cyan' },
  interrupted: { label: 'Stopped early', ink: 'text-neon-amber' },
};

const GAME_STATUS: Record<string, { label: string; ink: string }> = {
  approved: { label: 'Approved', ink: 'text-muted' },
  pending_review: { label: 'Pending review', ink: 'text-neon-amber' },
  rejected: { label: 'Rejected', ink: 'ink-danger' },
};

const RESOLUTION_LABEL: Record<string, string> = { fixed: 'Fixed', upstream: 'Upstream', dismissed: 'Dismissed' };

const JUMP: JumpItem[] = [
  { id: 'review', title: 'To review', tone: 'pink' },
  { id: 'imports', title: 'Imports', tone: 'violet' },
  { id: 'cleanup', title: 'Clean up', tone: 'ice' },
  { id: 'games', title: 'Games', tone: 'cyan' },
];

/** The list is the last group: bring it into view for a control that just searched it. */
const showGames = () => document.getElementById('games')?.scrollIntoView?.({ block: 'start' });

/** A small word beside a name. */
const TAG = 'rounded border border-border px-1.5 py-0.5 text-xs whitespace-nowrap';
const ROW = 'rounded bg-raised/60 px-3 py-3';
const LIST = 'm-0 list-none space-y-2 p-0';

const makerYear = (g: { manufacturer: string | null; year: number | null }) =>
  [g.manufacturer, g.year].filter(Boolean).join(' ') || 'maker and year unknown';

const sourceName = (s: string | null) => (s ? SOURCE_LABELS[s] ?? s : 'manual');

/** A stored JSON list; anything else is an empty one. */
function storedList(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const PAGE_SIZE = 200;

export default function GlobalCatalogue() {
  const [games, setGames] = useState<GlobalGame[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [counts, setCounts] = useState<CatalogueCounts | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filterType, setFilterType] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [filterSource, setFilterSource] = useState('');
  const [expandedGame, setExpandedGame] = useState<string | null>(null);
  const [syncResult, setSyncResult] = useState<{ source: string; message: string } | null>(null);
  const [mergeSource, setMergeSource] = useState<GlobalGame | null>(null);
  const [mergeRestrictIds, setMergeRestrictIds] = useState<string[] | null>(null);
  const [editGame, setEditGame] = useState<GlobalGame | null>(null);

  // v2.25.0 report-a-problem review queue
  const [feedbackItems, setFeedbackItems] = useState<GameFeedbackItem[] | null>(null);
  const [feedbackView, setFeedbackView] = useState<'open' | 'resolved'>('open');
  // The open list is read as the page opens (X8.2: was set by the effect).
  const [feedbackLoading, setFeedbackLoading] = useState(true);
  const [feedbackFailed, setFeedbackFailed] = useState(false);
  // Open and Resolved share one list, and every search fills one list: only the newest read of each may.
  const feedbackSeq = useRef(0);
  const listSeq = useRef(0);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [ask, confirmDialog] = useConfirm();
  const { toast } = useToast();
  const [feedbackNotes, setFeedbackNotes] = useState<Record<string, string>>({});
  /** §5 — narrow the queue to the "not score-eligible" flags. */
  const [eligibilityOnly, setEligibilityOnly] = useState(false);

  // §4 — RA on-demand import panel .
  const [raQuery, setRaQuery] = useState('');

  const [auditData, setAuditData] = useState<DedupAuditResult | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [stripping, setStripping] = useState(false);
  const [bulkMerging, setBulkMerging] = useState(false);
  const [bulkMergeResult, setBulkMergeResult] = useState<BulkMergeResult | null>(null);

  // The read sets state in its promise callbacks (X8.2). Switching list is
  // loading from the render that switches; a reload after an action keeps
  // the list on screen.
  const readFeedback = useCallback((view: 'open' | 'resolved') => {
    const seq = ++feedbackSeq.current;
    const newest = () => seq === feedbackSeq.current;
    return api.get<GameFeedbackItem[]>(`/admin/catalogue/feedback${view === 'resolved' ? '?status=resolved' : ''}`)
      .then(rows => {
        if (!newest()) return;
        setFeedbackItems(rows || []);
        setFeedbackFailed(false);
      })
      .catch((err: unknown) => {
        console.error('Failed to load game feedback:', err);
        if (newest()) setFeedbackFailed(true);
      })
      .finally(() => { if (newest()) setFeedbackLoading(false); });
  }, []);
  const feedbackViewChanged = useDepsChanged([feedbackView]);
  if (feedbackViewChanged) setFeedbackLoading(true);

  useEffect(() => { readFeedback(feedbackView); }, [feedbackView, readFeedback]);

  const handleResolveFeedback = async (id: string, resolution: 'fixed' | 'upstream' | 'dismissed') => {
    setResolvingId(id);
    try {
      await api.post(`/admin/catalogue/feedback/${id}/resolve`, {
        resolution,
        note: feedbackNotes[id]?.trim() || undefined,
      });
      await readFeedback(feedbackView);
    } catch (err) {
      console.error('Failed to resolve feedback:', err);
      toast(err instanceof Error ? err.message : 'Resolve failed', 'error');
    } finally {
      setResolvingId(null);
    }
  };

  /**
   * §4 — after an import, put the admin ON the row. `setSearch` is what brings
   * it into the (server-filtered, paginated) list; expanding it saves the click
   * that would otherwise be needed to see the eligibility verdict and RA ids.
   */
  const handleRAImported = useCallback((result: { game: { id: string; name: string } }) => {
    setSearch(result.game?.name || '');
    setExpandedGame(result.game?.id ?? null);
    showGames();
  }, []);

  // The read sets state in its promise callbacks (X8.2). A new search or
  // filter clears the last error in the render that changes it; a reload
  // after an action clears it too.
  const readData = useCallback(() => {
    const seq = ++listSeq.current;
    const newest = () => seq === listSeq.current;
    return Promise.all([
    api.get<{ data: GlobalGame[]; total?: number; hasMore: boolean }>('/admin/catalogue/games' +
      buildQuery({ search, type: filterType, status: filterStatus, source: filterSource, limit: String(PAGE_SIZE) })),
    api.get<CatalogueCounts>('/admin/catalogue/counts'),
    api.get<SyncLog[]>('/admin/catalogue/sync-status'),
  ])
    .then(([gamesRes, countsRes, syncRes]) => {
      if (!newest()) return;
      setGames(gamesRes.data || []);
      setTotalMatching(gamesRes.total ?? gamesRes.data?.length ?? 0);
      setHasMore(Boolean(gamesRes.hasMore));
      setCounts(countsRes);
      setSyncStatus(syncRes || []);
    })
    .catch((err: unknown) => {
      console.error('Failed to load global catalogue:', err);
      if (!newest()) return;
      setLoadError(err instanceof Error ? err.message : 'Failed to load catalogue data');
      setGames([]);
    })
    .finally(() => { if (newest()) setLoading(false); });
  }, [search, filterType, filterStatus, filterSource]);
  const loadData = () => {
    setLoadError(null);
    return readData();
  };
  const filtersChangedForLoad = useDepsChanged([search, filterType, filterStatus, filterSource]);
  if (filtersChangedForLoad) setLoadError(null);

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    const seq = listSeq.current;
    try {
      const res = await api.get<{ data: GlobalGame[]; total?: number; hasMore: boolean }>(
        '/admin/catalogue/games' + buildQuery({
          search, type: filterType, status: filterStatus, source: filterSource,
          limit: String(PAGE_SIZE), offset: String(games.length),
        })
      );
      // The search changed meanwhile: these rows belong to the old one.
      if (seq !== listSeq.current) return;
      setGames(prev => [...prev, ...(res.data || [])]);
      setHasMore(Boolean(res.hasMore));
    } catch (err) {
      console.error('Failed to load more games:', err);
      toast('Could not load more games', 'error');
    } finally {
      setLoadingMore(false);
    }
  }, [games.length, hasMore, loadingMore, search, filterType, filterStatus, filterSource, toast]);

  useEffect(() => { readData(); }, [readData]);

  const handleSync = async (source: string) => {
    setSyncing(source);
    setSyncResult(null);
    try {
      // Kick off background sync. Backend returns 202 immediately.
      await api.post<{ success: boolean; started: boolean; source: string }>(
        `/admin/catalogue/sync-${source}`, {}
      );

      setSyncResult({
        source,
        message: `${SOURCE_LABELS[source]} sync started in background. Polling for completion...`,
      });

      // Poll sync-status every 2s until this source's log has a completed_at
      // eslint-disable-next-line react-hooks/purity -- false positive: this runs in the Sync button's async handler, never during render
      const startedAt = Date.now();
      const TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes safety cap

      // eslint-disable-next-line react-hooks/purity -- false positive: this runs in the Sync button's async handler, never during render
      while (Date.now() - startedAt < TIMEOUT_MS) {
        await new Promise(r => setTimeout(r, 2000));
        try {
          const logs = await api.get<SyncLog[]>('/admin/catalogue/sync-status');
          setSyncStatus(logs);
          const latest = logs.find(l => l.source === (SYNC_LOG_SOURCE[source] || source));
          // Live progress while it works — a bulk IGDB run is hours long and
          // "started in background" was the last thing the admin heard.
          if (latest && !latest.completed_at) {
            const progress = syncProgressLabel(latest);
            if (progress) {
              setSyncResult({ source, message: `${SOURCE_LABELS[source]} sync running — ${progress}` });
            }
          }
          if (latest && latest.completed_at) {
            const imported = latest.records_imported || 0;
            const updated = latest.records_updated || 0;
            const skipped = latest.records_skipped || 0;
            if (latest.status === 'error') {
              setSyncResult({
                source,
                message: `${SOURCE_LABELS[source]} sync failed. Check logs for details.` +
                  ' Syncing again resumes from where it stopped.',
              });
            } else {
              const expected = latest.expected_total ?? null;
              const fetched = latest.records_fetched ?? 0;
              setSyncResult({
                source,
                message: `${SOURCE_LABELS[source]}: ${imported} imported, ${updated} updated` +
                  (skipped ? `, ${skipped} skipped` : '') +
                  (latest.status === 'partial'
                    ? expected
                      ? ` (partial — ${fetched} of ~${expected} rows; sync again to resume)`
                      : ' (partial — some errors)'
                    : '') +
                  (latest.summary ? ` — ${latest.summary}` : ''),
              });
            }
            await loadData();
            return;
          }
        } catch {
          // Transient poll failure — keep trying
        }
      }

      setSyncResult({
        source,
        message: `${SOURCE_LABELS[source]} sync is still running after 15 minutes — that is expected for a ` +
          `full bulk import. It keeps going in the background; this card shows live progress.`,
      });
      await loadData();
    } catch (err) {
      // A 409 (single-flight: a run is already in flight) arrives here as the
      // server's message. It is not a failure to report as one.
      const message = err instanceof Error ? err.message : String(err);
      const alreadyRunning = message.toLowerCase().includes('already running');
      setSyncResult({
        source,
        message: alreadyRunning
          ? `${SOURCE_LABELS[source]}: ${message}`
          : `${SOURCE_LABELS[source]} sync failed to start: ${message}`,
      });
      if (alreadyRunning) await loadData();
    } finally {
      setSyncing(null);
    }
  };

  const handleStatusChange = async (gameId: string, newStatus: string) => {
    try {
      await api.patch(`/admin/catalogue/games/${gameId}/status`, { status: newStatus });
      await loadData();
    } catch (err) {
      console.error('Failed to update game status:', err);
      toast(err instanceof Error ? err.message : 'Failed to update game status', 'error');
    }
  };

  const handleDelete = async (gameId: string) => {
    if (!await ask({ title: 'Delete this game from the global catalogue?', message: 'This cannot be undone.', confirmLabel: 'Delete' })) return;
    try {
      await api.delete(`/admin/catalogue/games/${gameId}`);
      await loadData();
    } catch (err) {
      console.error('Failed to delete game:', err);
      toast(err instanceof Error ? err.message : 'Failed to delete game', 'error');
    }
  };

  const handleMergeOpen = (game: GlobalGame) => {
    setMergeRestrictIds(null);
    setMergeSource(game);
  };

  const handleGroupMerge = async (group: SharedIpdbGroup, rowId: string) => {
    setAuditError(null);
    try {
      const full = await api.get<GlobalGame>(`/admin/catalogue/games/${rowId}`);
      setMergeRestrictIds(group.rows.map(r => r.id).filter(id => id !== rowId));
      setMergeSource(full);
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Failed to load game for merge');
    }
  };

  const runAudit = async () => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      const res = await api.get<DedupAuditResult>('/admin/catalogue/dedup-audit');
      setAuditData(res);
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Failed to run dedup audit');
      setAuditData(null);
    } finally {
      setAuditLoading(false);
    }
  };

  const stripIds = async (ids: string[]) => {
    if (ids.length === 0) return;
    setStripping(true);
    setAuditError(null);
    try {
      await api.post<{ stripped: number; skipped: number; results: unknown }>(
        '/admin/catalogue/dedup-audit/strip', { ids }
      );
      await runAudit();
      await loadData();
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Could not remove the IPDB links');
    } finally {
      setStripping(false);
    }
  };

  const handleStripOne = async (id: string) => {
    if (!await ask({
      title: 'Remove the IPDB link from this game?', message: 'The game itself is kept. Only its link to IPDB is removed.', confirmLabel: 'Remove link',
    })) return;
    stripIds([id]);
  };

  const handleStripAll = async () => {
    if (!auditData || auditData.suspects.length === 0) return;
    if (!await ask({
      title: auditData.suspects.length === 1 ? 'Remove the IPDB link from this game?' : `Remove the IPDB link from all ${auditData.suspects.length} of these games?`, message: 'The games themselves are kept. This cannot be undone.', confirmLabel: 'Remove links',
    })) return;
    stripIds(auditData.suspects.map(s => s.id));
  };

  // v2.21.2: surface the existing v2.13.0 safe bulk-merge endpoint on the
  // audit card — merges shared-IPDB groups that pass the strict heuristic
  // (same year, normalized-manufacturer agreement, no community/digital
  // markers) and reports per-group skip reasons for the rest.
  const runBulkMerge = async (dry: boolean) => {
    if (!dry && !await ask({
      title: 'Merge the safe groups?',
      message: 'Every group with the same year and the same maker becomes one game. The rest are left alone. This cannot be undone: preview it first if you are not sure.',
      confirmLabel: 'Merge',
    })) return;
    setBulkMerging(true);
    setAuditError(null);
    try {
      const res = await api.post<BulkMergeResult>(
        `/admin/catalogue/merge-ipdb-duplicates${dry ? '?dry=true' : ''}`, {}
      );
      setBulkMergeResult(res);
      if (!dry) {
        await runAudit();
        await loadData();
      }
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Bulk merge failed');
    } finally {
      setBulkMerging(false);
    }
  };

  const visibleFeedback = (feedbackItems ?? []).filter(
    item => !eligibilityOnly || item.field === 'not_score_eligible',
  );

  return (
    <PageShell width="admin">
      {confirmDialog}
      <PageTitle title="Global Game Catalogue" sub="Every game Arcaid knows, for all rooms." />
      <PageShell width="admin" jump={JUMP} className="mt-6">
        <PanelGroup id="review" tone="pink" title="To review" sub="Games and corrections that wait for you.">
          <Panel wide title="Catalogue overview">
            {counts ? (
              <StatTiles tiles={[
                { label: 'All games', value: (counts.total ?? 0).toLocaleString() },
                { label: 'Approved', value: (counts.approved ?? 0).toLocaleString() },
                { label: 'Pending review', value: (counts.pending ?? 0).toLocaleString() },
                { label: 'Rejected', value: (counts.rejected ?? 0).toLocaleString() },
              ]} />
            ) : loading ? (
              <SkeletonTiles count={4} label="Loading the counts" />
            ) : (
              <p className="m-0 text-sm ink-danger">Could not load the counts.</p>
            )}
          </Panel>

          {/* C23.3.3 (ADR 0053) — provisional games an import made: keep or merge */}
          <ReviewQueueCard />

          {/* v2.25.0 — report-a-problem review queue */}
          <Panel wide title="Game info reports">
            <p className="mt-0 mb-3 max-w-[90ch] text-sm text-muted">
              What players say is wrong about a game. Correct it under Games, then press Fixed. Press Upstream when the
              value comes from another site (VPS, OPDB, IPDB) and has to be corrected there.
            </p>
            {/* §5 — the eligibility flags are a different job from corrections
                (delete or merge, not edit a field), so the queue can be
                narrowed to them. */}
            <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Show reports">
              {(['open', 'resolved'] as const).map(v => (
                <button key={v} type="button" onClick={() => setFeedbackView(v)} aria-pressed={feedbackView === v} className={chipClass(feedbackView === v)}>
                  {v === 'open' ? `Open${feedbackItems && feedbackView === 'open' && !feedbackLoading ? ` (${feedbackItems.length})` : ''}` : 'Resolved'}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setEligibilityOnly(o => !o)}
                data-testid="feedback-eligibility-filter"
                aria-pressed={eligibilityOnly}
                className={chipClass(eligibilityOnly)}
              >
                Only "not score-based"
              </button>
            </div>

            {feedbackLoading ? (
              <SkeletonRows label="Loading reports" />
            ) : feedbackFailed ? (
              <p className="m-0 text-sm ink-danger" role="alert">Could not load the reports. Reload the page to try again.</p>
            ) : visibleFeedback.length === 0 ? (
              <p className="m-0 text-sm text-muted">
                {eligibilityOnly
                  ? 'No game is reported as not score-based.'
                  : feedbackView === 'open' ? 'No open reports.' : 'No resolved reports yet.'}
              </p>
            ) : (
              <ul className={LIST} aria-label="Game info reports">
                {visibleFeedback.map(item => (
                  <FeedbackRow
                    key={item.id}
                    item={item}
                    note={feedbackNotes[item.id] || ''}
                    busy={resolvingId === item.id}
                    onNote={v => setFeedbackNotes(n => ({ ...n, [item.id]: v }))}
                    onResolve={r => handleResolveFeedback(item.id, r)}
                    onFind={() => { setSearch(item.live_name ?? item.game_name); showGames(); }}
                  />
                ))}
              </ul>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="imports" tone="violet" title="Imports" sub="Bring games in from other sites.">
          <Panel wide title="Catalogue sync">
            <div className="flex flex-wrap gap-2">
              {['vps', 'wizard', 'opdb', 'igdb', 'steam-pinball', 'fx-vr', 'atgames', 'ra-masterlist'].map(source => (
                <Button key={source} variant="secondary" size="sm" onClick={() => handleSync(source)} disabled={syncing !== null}>
                  <RefreshCw size={14} aria-hidden="true" className={syncing === source ? 'animate-spin' : ''} />
                  Sync {SOURCE_LABELS[source]}
                </Button>
              ))}
            </div>

            {syncResult && (
              <p role="status" className={`mt-3 mb-0 text-sm ${syncResult.message.includes('failed') ? 'ink-danger' : 'text-primary'}`}>
                {syncResult.message}
              </p>
            )}

            {/* Last run of each source */}
            {syncStatus.length > 0 && (
              <ul className="mt-4 mb-0 grid list-none gap-2 p-0 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" aria-label="Last sync of each source">
                {syncStatus.map(log => {
                  const progress = syncProgressLabel(log);
                  const status = SYNC_STATUS[log.status] ?? { label: log.status, ink: 'text-muted' };
                  return (
                    <li key={log.id} className={`${ROW} text-[13px] text-muted`}>
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                        <span className="font-medium text-primary">{SOURCE_LABELS[log.source] || log.source}</span>
                        <span className={status.ink}>{status.label}</span>
                      </div>
                      {progress && <div className="text-neon-cyan">{progress}</div>}
                      {log.status === 'interrupted' && <div>Sync again to carry on from there.</div>}
                      <div>{log.records_imported} new, {log.records_updated} updated</div>
                      {log.summary && <div className="wrap-anywhere">{log.summary}</div>}
                      <div>{formatDate(log.heartbeat_at || log.completed_at || log.started_at)}</div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>

          {/* Contract §4 — the shared RA search; the /admin endpoint twin is
              the only difference from the Global Scoreboard's. */}
          <Panel wide title="RetroAchievements">
            <p className="mt-0 mb-3 max-w-[90ch] text-sm text-muted">
              Find one game on RetroAchievements and add it. It is approved at once, and every room can use it.
            </p>
            <SearchInput
              id="ra-import-search"
              label="Game title"
              placeholder="Search RetroAchievements"
              value={raQuery}
              onChange={e => setRaQuery(e.target.value)}
              className="max-w-lg"
            />
            <RAGameSearch
              basePath="/admin/ra-catalogue"
              authMode="admin"
              query={raQuery}
              canImport
              actionLabel="Import"
              heading="On RetroAchievements"
              showEligibility
              showConfigHint
              onImported={handleRAImported}
              variant="bare"
              className="mt-3 px-0!"
            />
          </Panel>
        </PanelGroup>

        <PanelGroup id="cleanup" tone="ice" title="Clean up" sub="Find games listed twice, or tied to the wrong machine.">
          {/* C23.1 (ADR 0053) — how far the catalogue is from one row per real game */}
          <CatalogueHealthCard />

          {/* Dedup audit — IPDB links that name a theme rather than the machine */}
          <Panel wide title="IPDB links">
            <p className="mt-0 mb-3 max-w-[90ch] text-sm text-muted">
              Finds games whose IPDB link looks wrong: a virtual-only or fan-made table, or one with no maker, that
              carries a real machine's link. It also lists games that share one link.
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button variant="secondary" size="sm" onClick={runAudit} disabled={auditLoading}>
                <RefreshCw size={14} aria-hidden="true" className={auditLoading ? 'animate-spin' : ''} />
                {auditLoading ? 'Checking…' : auditData ? 'Check again' : 'Check the links'}
              </Button>
              {auditData && (
                <span className="text-sm text-muted">
                  {auditData.summary.suspectCount} doubtful link{auditData.summary.suspectCount === 1 ? '' : 's'}
                  {' · '}
                  {auditData.summary.sharedGroupCount} shared link{auditData.summary.sharedGroupCount === 1 ? '' : 's'}
                  {' · '}
                  {auditData.summary.scannedRows.toLocaleString()} games checked
                </span>
              )}
            </div>

            {auditError && <p className="mt-3 mb-0 text-sm ink-danger" role="alert">{auditError}</p>}

            {auditData && auditData.summary.suspectCount === 0 && auditData.summary.sharedGroupCount === 0 && (
              <p className="mt-3 mb-0 text-sm text-muted">Nothing found. Every link looks right.</p>
            )}

            {auditData && auditData.suspects.length > 0 && (
              <section className="mt-5" aria-labelledby="audit-suspects">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h4 id="audit-suspects" className="m-0 text-sm font-medium text-primary">Doubtful links ({auditData.suspects.length})</h4>
                  <Button variant="danger" size="xs" onClick={handleStripAll} disabled={stripping}>
                    {stripping ? 'Removing…' : auditData.suspects.length === 1 ? 'Remove the link' : `Remove all ${auditData.suspects.length} links`}
                  </Button>
                </div>
                <ul className={LIST}>
                  {auditData.suspects.map(s => (
                    <li key={s.id} className={`${ROW} flex flex-wrap items-center justify-between gap-x-4 gap-y-2`}>
                      <div className="min-w-0">
                        <div className="font-medium text-primary wrap-anywhere">{s.name}</div>
                        <div className="text-[13px] text-muted">
                          {makerYear(s)} · {sourceName(s.imported_from)}
                          {s.ipdb_url && <> · <OutLink href={s.ipdb_url}>IPDB page</OutLink></>}
                        </div>
                      </div>
                      <Button variant="secondary" size="xs" onClick={() => handleStripOne(s.id)} disabled={stripping} aria-label={`Remove the IPDB link from ${s.name}`}>
                        Remove link
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {auditData && auditData.summary.sharedGroupCount > 0 && (
              <section className="mt-5" aria-labelledby="audit-shared">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h4 id="audit-shared" className="m-0 text-sm font-medium text-primary">Games that share a link ({auditData.summary.sharedGroupCount})</h4>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Merge many at once">
                    <Button variant="secondary" size="xs" onClick={() => runBulkMerge(true)} disabled={bulkMerging}>
                      {bulkMerging ? 'Working…' : 'Preview the safe merges'}
                    </Button>
                    <Button variant="danger" size="xs" onClick={() => runBulkMerge(false)} disabled={bulkMerging}>
                      Merge the safe ones
                    </Button>
                  </div>
                </div>
                {bulkMergeResult && <BulkMergeOutcome result={bulkMergeResult} />}
                <ul className={LIST}>
                  {auditData.sharedIpdbGroups.map(group => (
                    <SharedGroupRow key={group.ipdbId} group={group} onMergeRow={handleGroupMerge} />
                  ))}
                </ul>
              </section>
            )}
            {bulkMergeResult && !(auditData && auditData.summary.sharedGroupCount > 0) && (
              <div className="mt-4"><BulkMergeOutcome result={bulkMergeResult} /></div>
            )}
          </Panel>

          {/* C14 (v2.257.0) — fold the README-era Wizard rows into their VPS games */}
          <OldWizardRowsCard />
        </PanelGroup>

        <PanelGroup id="games" tone="cyan" title="Games" sub="Search the catalogue, approve, edit, merge or delete.">
          <Panel wide title="Browse games">
            <div className="mb-4 grid gap-3 sm:grid-cols-3 xl:grid-cols-[2fr_1fr_1fr_1fr]">
              <SearchInput
                id="catalogue-search"
                label="Game"
                placeholder="Search games"
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="min-w-0 sm:col-span-3 xl:col-span-1"
              />
              <Select id="catalogue-type" label="Type" value={filterType} onChange={e => setFilterType(e.target.value)}>
                <option value="">All types</option>
                <option value="pinball">Pinball</option>
                <option value="arcade">Arcade</option>
                <option value="video_game">Video game</option>
              </Select>
              <Select id="catalogue-status" label="Status" value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
                <option value="">Any status</option>
                <option value="approved">Approved</option>
                <option value="pending_review">Pending review</option>
                <option value="rejected">Rejected</option>
              </Select>
              <Select id="catalogue-source" label="Source" value={filterSource} onChange={e => setFilterSource(e.target.value)}>
                <option value="">All sources</option>
                <option value="vps">VPS</option>
                <option value="opdb">OPDB</option>
                <option value="igdb">IGDB</option>
                <option value="wizard">Wizard</option>
                <option value="mame">Arcade list (MAME)</option>
                <option value="manual">Manual</option>
              </Select>
            </div>

            {loading ? (
              <SkeletonRows count={6} label="Loading games" />
            ) : loadError ? (
              <div role="alert" className="flex flex-wrap items-center gap-3 text-sm ink-danger">
                <span>Could not load the games: {loadError}</span>
                <Button variant="secondary" size="xs" onClick={() => { setLoading(true); loadData(); }}>Try again</Button>
              </div>
            ) : games.length === 0 ? (
              <p className="m-0 text-sm text-muted">No games found. Change the search or the filters, or sync a source.</p>
            ) : (<>
              <p className="mt-0 mb-2 text-[13px] text-muted">
                {games.length.toLocaleString()} of {totalMatching.toLocaleString()} games shown
              </p>
              <ul className="m-0 list-none space-y-1.5 p-0" aria-label="Games">
                {games.map(game => (
                  <GameRow
                    key={game.id}
                    game={game}
                    expanded={expandedGame === game.id}
                    onToggle={() => setExpandedGame(expandedGame === game.id ? null : game.id)}
                    onStatusChange={handleStatusChange}
                    onDelete={handleDelete}
                    onMerge={handleMergeOpen}
                    onEdit={setEditGame}
                  />
                ))}
              </ul>
            </>)}
            {hasMore && !loading && !loadError && (
              <div className="mt-4 flex justify-center">
                <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? 'Loading…' : `Load more (${(totalMatching - games.length).toLocaleString()} left)`}
                </Button>
              </div>
            )}
          </Panel>
        </PanelGroup>
      </PageShell>

      {mergeSource && (
        <MergeModal
          source={mergeSource}
          restrictToIds={mergeRestrictIds ?? undefined}
          onClose={() => { setMergeSource(null); setMergeRestrictIds(null); }}
          onComplete={async () => {
            setMergeSource(null);
            setMergeRestrictIds(null);
            await loadData();
            if (auditData) await runAudit();
          }}
        />
      )}

      {editGame && (
        <EditCatalogueGameModal
          gameId={editGame.id}
          name={editGame.name}
          onClose={() => setEditGame(null)}
          onSaved={async () => {
            setEditGame(null);
            await loadData();
          }}
        />
      )}
    </PageShell>
  );
}

function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" title={href} className="inline-flex items-center gap-1 text-neon-cyan hover:underline">
      {children} <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

/** One report of wrong game info, with its answer or the three ways to answer it. */
function FeedbackRow({ item, note, busy, onNote, onResolve, onFind }: {
  item: GameFeedbackItem;
  note: string;
  busy: boolean;
  onNote: (v: string) => void;
  onResolve: (r: 'fixed' | 'upstream' | 'dismissed') => void;
  onFind: () => void;
}) {
  const src = feedbackFieldSource(item);
  const removed = item.live_name === null;
  const name = item.live_name ?? item.game_name;
  const notScored = item.field === 'not_score_eligible';
  return (
    <li className={`${ROW} grid gap-x-6 gap-y-3 xl:grid-cols-[minmax(0,1fr)_auto]`}>
      <div className="min-w-0 text-[13px] text-muted">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium text-primary wrap-anywhere">{name}</span>
          {/* §5 — "not score-based" asks whether the game belongs here at all,
              so it does not wear the colour of a correction. */}
          <span data-testid="feedback-field-badge" data-field={item.field} className={`${TAG} ${notScored ? 'text-neon-amber' : 'text-neon-cyan'}`}>
            {FEEDBACK_FIELD_LABELS[item.field] || item.field}
          </span>
          {removed && <span className={TAG}>Game removed</span>}
        </div>
        <div className="mt-1 text-sm wrap-anywhere">
          {notScored ? (
            <>
              Reported as not a score game.{' '}
              {item.current_value
                ? <>RetroAchievements said when it was added: <span className="text-primary">{item.current_value.replace('_', ' ')}</span>.</>
                : 'RetroAchievements has nothing on it.'}
            </>
          ) : (
            <>
              {item.current_value != null && <>Now: <span className="text-primary">{item.current_value}</span></>}
              {item.suggested_value && <>{item.current_value != null && ' → '}Suggested: <span className="text-primary">{item.suggested_value}</span></>}
            </>
          )}
        </div>
        {item.note && <p className="mt-1 mb-0 text-sm whitespace-pre-wrap wrap-anywhere">{item.note}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>From {nameOrId(item.reporter_display_name, item.reporter_username, item.reporter_discord_id)}</span>
          <span>{parseServerDate(item.created_at)?.toLocaleString() ?? ''}</span>
          {!notScored && <span>{src === 'manual' ? 'Value set by us' : src ? `Value from ${sourceName(src)}` : 'Source of the value unknown'}</span>}
          {item.ipdb_url && <OutLink href={item.ipdb_url}>IPDB</OutLink>}
          {item.opdb_id && <OutLink href={`https://opdb.org/machines/${item.opdb_id}`}>OPDB</OutLink>}
          {!removed && <button type="button" onClick={onFind} className={textButtonClass}>Find in the list</button>}
        </div>
      </div>
      {item.resolved_at ? (
        <div className="min-w-0 text-[13px] text-muted xl:max-w-80 xl:text-right">
          <span className="text-primary">{RESOLUTION_LABEL[item.resolution ?? ''] ?? item.resolution}</span>
          {item.resolution_note && <p className="mt-1 mb-0 wrap-anywhere">{item.resolution_note}</p>}
        </div>
      ) : (
        <div className="min-w-0 space-y-2 xl:w-80">
          <TextInput id={`feedback-note-${item.id}`} label="Note" optional value={note} onChange={e => onNote(e.target.value)} maxLength={1000} />
          <div className="flex flex-wrap gap-2" role="group" aria-label={`Actions for ${name}`}>
            <Button size="xs" disabled={busy} onClick={() => onResolve('fixed')}>Fixed</Button>
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => onResolve('upstream')}>Upstream</Button>
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => onResolve('dismissed')}>Dismiss</Button>
          </div>
        </div>
      )}
    </li>
  );
}

function GameRow({
  game,
  expanded,
  onToggle,
  onStatusChange,
  onDelete,
  onMerge,
  onEdit,
}: {
  game: GlobalGame;
  expanded: boolean;
  onToggle: () => void;
  onStatusChange: (id: string, status: string) => void;
  onDelete: (id: string) => void;
  onMerge: (game: GlobalGame) => void;
  onEdit: (game: GlobalGame) => void;
}) {
  const platforms = storedList(game.platforms).map(p => getLegacyPlatformLabel(p));
  const features = storedList(game.features);
  const sources = deriveSources(game).map(sourceName);
  const eligibilityHint = game.score_eligibility
    ? ELIGIBILITY_HINTS[game.score_eligibility] || null
    : null;
  const status = GAME_STATUS[game.status] ?? { label: game.status.replace('_', ' '), ink: 'text-muted' };
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <li className="rounded bg-raised/60">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="part-focus flex w-full cursor-pointer items-start gap-2 rounded border-0 bg-transparent px-3 py-2 text-left pointer-coarse:min-h-11"
      >
        <Chevron size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-1 lg:flex-row lg:items-start lg:justify-between">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-primary wrap-anywhere">{game.name}</span>
            {/* The studio stands beside the maker, never instead of it: a
                Gottlieb machine published by FarSight shows both. */}
            <span className="block text-[13px] text-muted">
              {[...new Set([catalogueTypeLabel(game.type), makerYear(game), game.studio && `published by ${game.studio}`, ...platforms].filter(Boolean))].join(' · ')}
            </span>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-2 text-[13px] text-muted lg:max-w-[45%] lg:justify-end">
            <AvailabilityChips features={features} />
            {/* §5 — the verdict at import, a quiet sign for admins only. */}
            {eligibilityHint && (
              <span className={`${TAG} text-neon-amber`} title={eligibilityHint} data-testid="catalogue-eligibility-hint">
                {game.score_eligibility === 'time' ? 'Time-based?' : 'Not score-based?'}
              </span>
            )}
            {sources.length > 0 && <span>{sources.join(', ')}</span>}
            <span className={status.ink}>{status.label}</span>
          </span>
        </span>
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-border px-3 py-3 text-sm sm:pl-9">
          <WizardAliasesNote names={game.wizard_aliases} />
          <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Detail label="Platforms" value={platforms.join(', ') || 'None'} />
            <Detail label="Subtype" value={game.subtype || '-'} />
            <Detail label="OPDB ID" value={game.opdb_id || '-'} />
            <Detail label="VPS ID" value={game.vps_id || '-'} />
            <Detail label="IGDB ID" value={game.igdb_id?.toString() || '-'} />
            <Detail label="Source" value={sources.length > 0 ? sources.join(', ') : 'manual'} />
            {game.ra_id != null && (
              <>
                <Detail label="RetroAchievements ID" value={String(game.ra_id)} />
                <Detail
                  label="Score game"
                  value={
                    (game.score_eligibility || 'unknown').replace('_', ' ') +
                    (game.ra_leaderboard_count != null
                      ? ` (${game.ra_leaderboard_count} board${game.ra_leaderboard_count === 1 ? '' : 's'})`
                      : '')
                  }
                />
              </>
            )}
          </dl>
          {eligibilityHint && <p className="text-[13px] text-muted">{eligibilityHint}</p>}
          <SourceLinks game={game} />
          <SameNameCheck id={game.id} name={game.name} type={game.type} />

          <div className="flex flex-wrap gap-2 pt-1" role="group" aria-label={`Actions for ${game.name}`}>
            {game.status !== 'approved' && <Button size="xs" onClick={() => onStatusChange(game.id, 'approved')}>Approve</Button>}
            {game.status !== 'rejected' && <Button variant="secondary" size="xs" onClick={() => onStatusChange(game.id, 'rejected')}>Reject</Button>}
            <Button variant="secondary" size="xs" onClick={() => onEdit(game)}>Edit</Button>
            <Button variant="secondary" size="xs" onClick={() => onMerge(game)}>Merge into…</Button>
            <Button variant="danger" size="xs" onClick={() => onDelete(game.id)}>Delete</Button>
          </div>
        </div>
      )}
    </li>
  );
}

/** Every page this game came from: the stored downloads, then its own link when that is not among them. */
function SourceLinks({ game }: { game: GlobalGame }) {
  type DownloadEntry = { format?: string; url: string; version?: string };
  let entries: DownloadEntry[] = [];
  try {
    const parsed = JSON.parse(game.table_download_urls || '[]');
    if (Array.isArray(parsed)) entries = parsed.filter((e): e is DownloadEntry => !!e?.url);
  } catch { /* ignore malformed JSON */ }
  if (game.external_url && !entries.some(e => e.url === game.external_url)) {
    entries.push({ format: 'source', url: game.external_url });
  }
  if (entries.length === 0) return null;
  return (
    <div>
      <div className="text-[13px] text-muted">Links</div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
        {entries.map((e, i) => (
          <OutLink key={`${e.url}-${i}`} href={e.url}>
            {(e.format || 'source').toUpperCase()}{e.version ? ` v${e.version}` : ''}
          </OutLink>
        ))}
      </div>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[13px] text-muted">{label}</dt>
      <dd className="m-0 wrap-anywhere">{value}</dd>
    </div>
  );
}

/** What the "merge the safe ones" run did, or would do. */
function BulkMergeOutcome({ result }: { result: BulkMergeResult }) {
  const skipped = result.log.filter(l => l.action === 'skipped');
  const groups = (n: number) => `${n} group${n === 1 ? '' : 's'}`;
  return (
    <div className={`${ROW} mb-2 text-sm`} role="status">
      <div className="font-medium text-primary">
        {result.dryRun
          ? `Preview: ${groups(result.merged)} would merge, ${result.skipped} would be left alone. Nothing has changed.`
          : `Merged ${groups(result.merged)}, left ${result.skipped} alone.`}
      </div>
      {skipped.length > 0 && (
        <ul className="mt-2 mb-0 max-h-48 list-none space-y-1 overflow-y-auto p-0 text-[13px] text-muted">
          {skipped.map(l => (
            <li key={l.ipdb} className="wrap-anywhere">
              IPDB {l.ipdb}, left alone ({l.reason}): {l.rows.map(r => `${r.name} (${makerYear(r)})`).join(' · ')}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const GROUP_ADVICE: Record<string, string> = {
  merge: 'Looks like one game: merge them',
  'strip-virtual-side': 'Remove the link from the virtual table',
  review: 'Look closer before changing anything',
};

/** Games that carry the same IPDB id. One real machine should be one catalogue game. */
function SharedGroupRow({
  group,
  onMergeRow,
}: {
  group: SharedIpdbGroup;
  onMergeRow: (group: SharedIpdbGroup, rowId: string) => void;
}) {
  return (
    <li className={ROW}>
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
        <OutLink href={`https://www.ipdb.org/machine.cgi?id=${encodeURIComponent(group.ipdbId)}`}>IPDB {group.ipdbId}</OutLink>
        <span className="text-primary">{GROUP_ADVICE[group.suggestedAction] ?? group.suggestedAction}</span>
      </div>
      <ul className="m-0 list-none divide-y divide-border p-0">
        {group.rows.map(row => (
          <li key={row.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
            <div className="min-w-0">
              <div className="text-sm font-medium text-primary wrap-anywhere">{row.name}</div>
              <div className="text-[13px] text-muted">
                {makerYear(row)} · {sourceName(row.imported_from)} · {GAME_STATUS[row.status]?.label ?? row.status}
              </div>
            </div>
            {group.suggestedAction === 'merge' && group.rows.length > 1 && (
              <Button variant="secondary" size="xs" onClick={() => onMergeRow(group, row.id)} aria-label={`Merge ${row.name} into…`}>
                Merge into…
              </Button>
            )}
          </li>
        ))}
      </ul>
    </li>
  );
}

/**
 * v2.12.1: derive the displayed source list to match the backend filter.
 * Backend treats a row as "in VPS" if it has vps_id, "in Wizard" if it has
 * wizard_auto/wizard_manual in features, etc. — independently of where the
 * row was first imported. The display follows the same evidence-based rule
 * so legacy rows with imported_from=null still show their actual sources.
 */
function deriveSources(game: GlobalGame): string[] {
  const merged: string[] = (() => {
    if (!game.merged_from_sources) return [];
    try {
      const parsed = JSON.parse(game.merged_from_sources);
      return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
    } catch { return []; }
  })();
  const features: string[] = (() => {
    try {
      const parsed = JSON.parse(game.features || '[]');
      return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === 'string') : [];
    } catch { return []; }
  })();
  const evidence: string[] = [];
  if (game.vps_id) evidence.push('vps');
  if (game.opdb_id) evidence.push('opdb');
  if (game.igdb_id) evidence.push('igdb');
  // An RA-imported row carries `ra_id` whether or not `imported_from` was set
  // (an RA import onto an existing IGDB row ENRICHES it, §3), so the badge has
  // to read the external id, not the provenance string.
  if (game.ra_id) evidence.push('ra');
  // Same rule, same reason: the AtGames importer ENRICHES existing rows far
  // more often than it creates them (208 updated vs 71 created on the first
  // real run), and an enriched row keeps whatever `imported_from` it already
  // had — `null` for 123 of them, which rendered as the fallback "manual"
  // even though the row demonstrably is on AtGames. The id is the evidence.
  if (game.atgames_id) evidence.push('atgames');
  if (features.includes('wizard_auto') || features.includes('wizard_manual')) evidence.push('wizard');
  return Array.from(new Set([
    ...(game.imported_from ? [game.imported_from] : []),
    ...merged,
    ...evidence,
  ]));
}

function buildQuery(params: Record<string, string>): string {
  const entries = Object.entries(params).filter(([, v]) => v);
  if (entries.length === 0) return '';
  return '?' + entries.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/**
 * Merge dialog. The clicked row is the SOURCE; the admin picks a target from
 * a search-driven candidate list. The source is deleted on commit and its
 * content (download URLs, themes, designers, table authors, features,
 * description, images) is unioned onto the target via GlobalGameService.merge.
 *
 * UX guidance shown in the modal: pick the row WITH the external IDs as
 * target — the merge primitive only fills target gaps from source, so picking
 * the rich row as source loses iScored sync hooks (vps_id / opdb_id).
 */
function MergeModal({
  source,
  onClose,
  onComplete,
  restrictToIds,
}: {
  source: GlobalGame;
  onClose: () => void;
  onComplete: () => void;
  /** When set (dedup-audit "shared IPDB group" entry point), the candidate list is
   *  pre-scoped to exactly these row ids (fetched by id, not by name search) instead
   *  of the free-text search below — the group's rows may not share a name. */
  restrictToIds?: string[];
}) {
  const [search, setSearch] = useState(source.name);
  const [candidates, setCandidates] = useState<GlobalGame[]>([]);
  // Pre-scoped mode reads the group's other rows from the first render (X8.2).
  const [searching, setSearching] = useState(() => !!restrictToIds && restrictToIds.some(id => id !== source.id));
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<GlobalGame | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const cancelMergeRef = useRef<HTMLButtonElement>(null);

  // Pre-scoped mode: fetch the group's other rows by id — skips free-text search
  // entirely since rows in a shared-IPDB group may not share a name.
  // An empty group lists nothing, and a new group is loading, from the render
  // that brings it (X8.2).
  const groupChanged = useDepsChanged([restrictToIds, source.id]);
  if (groupChanged && restrictToIds) {
    if (restrictToIds.some(id => id !== source.id)) setSearching(true);
    else setCandidates([]);
  }
  useEffect(() => {
    if (!restrictToIds) return;
    const ids = restrictToIds.filter(id => id !== source.id);
    if (ids.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const results = await Promise.all(ids.map(id => api.get<GlobalGame>(`/admin/catalogue/games/${id}`)));
        if (!cancelled) setCandidates(results.filter((g): g is GlobalGame => !!g));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load group members');
      } finally {
        if (!cancelled) setSearching(false);
      }
    })();
    return () => { cancelled = true; };
  }, [restrictToIds, source.id]);

  // Debounced search against the same endpoint the catalogue list uses.
  // Skipped entirely in pre-scoped mode (see effect above).
  // An empty search lists nothing, cleared in the same render.
  const resetKeyChanged = useDepsChanged([search, source.id, restrictToIds]);
  if (resetKeyChanged && (!restrictToIds && !search.trim())) {
    setCandidates([]);
  }
  useEffect(() => {
    if (restrictToIds) return;
    const term = search.trim();
    if (!term) return;
    const handle = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await api.get<{ data: GlobalGame[] }>(
          '/admin/catalogue/games' + buildQuery({ search: term, limit: '25' })
        );
        // Hide the source itself from the candidate list.
        setCandidates((res.data || []).filter(g => g.id !== source.id));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Search failed');
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => clearTimeout(handle);
  }, [search, source.id, restrictToIds]);

  const runMerge = async () => {
    if (!confirmTarget) return;
    setMerging(true);
    setError(null);
    try {
      await api.post('/admin/catalogue/games/merge', {
        targetId: confirmTarget.id,
        sourceId: source.id,
      });
      onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Merge failed');
      setMerging(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={next => { if (!next && !merging) onClose(); }}
      size="lg"
      label="Merge"
      title="Merge into…"
      description={(
        <>
          Source: <span className="text-primary">{source.name}</span>
          {source.manufacturer && <> ({source.manufacturer}{source.year ? `, ${source.year}` : ''})</>}
        </>
      )}
      initialFocusRef={searchRef}
    >
      <div className="space-y-4">
        <p className="m-0 text-sm text-muted">
          <span className="font-medium text-neon-amber">Pick the game that has the VPS, OPDB or IPDB id.</span>{' '}
          It keeps its name, maker, year and ids, and takes the platforms, themes, credits and links this one has. This
          one is then deleted.
        </p>

        {restrictToIds ? (
          <p className="m-0 text-sm text-muted">
            These games share its IPDB link. Pick the one to merge{' '}
            <span className="text-primary">{source.name}</span> into.
          </p>
        ) : (
          <TextInput
            ref={searchRef}
            id="merge-target-search"
            label="Find target"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search by name…"
            autoComplete="off"
          />
        )}

        {error && !confirmTarget && (
          <p role="alert" className="m-0 text-sm ink-danger">{error}</p>
        )}

        <div className="space-y-2">
          {searching && <p className="m-0 text-[13px] text-muted">Searching…</p>}
          {!searching && candidates.length === 0 && search.trim() && (
            <p className="m-0 text-[13px] text-muted">No other games match.</p>
          )}
          {candidates.map(c => {
            const platforms = storedList(c.platforms);
            const ids = [
              c.vps_id ? `vps:${c.vps_id.slice(0, 6)}…` : null,
              c.opdb_id ? `opdb:${c.opdb_id.slice(0, 6)}…` : null,
              c.igdb_id ? `igdb:${c.igdb_id}` : null,
            ].filter(Boolean);
            const candidateSources = deriveSources(c);
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => { setError(null); setConfirmTarget(c); }}
                className={answerClass}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium text-primary">{c.name}</span>
                  {c.manufacturer && (
                    <span>
                      ({c.manufacturer}{c.year ? `, ${c.year}` : ''})
                    </span>
                  )}
                  <span className="ml-auto">
                    {candidateSources.length > 0 ? candidateSources.map(sourceName).join(', ') : 'manual'}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3">
                  {platforms.length > 0 && <span>{platforms.map(p => getLegacyPlatformLabel(p)).join(', ')}</span>}
                  {ids.length > 0 && (
                    <span className="text-neon-cyan">{ids.join(' · ')}</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Asked from inside the merge dialog, so Escape or a press outside closes the question only. */}
      {confirmTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !merging) setConfirmTarget(null); }}
          tone="red"
          label="Merge"
          title="Confirm merge"
          description={(
            <>
              Merge <span className="text-primary font-medium">{source.name}</span>
              {' '}into <span className="text-primary font-medium">{confirmTarget.name}</span>?
            </>
          )}
          initialFocusRef={cancelMergeRef}
          footer={(
            <>
              <Button ref={cancelMergeRef} variant="secondary" onClick={() => setConfirmTarget(null)} disabled={merging}>
                Cancel
              </Button>
              <Button variant="danger" onClick={runMerge} disabled={merging}>
                {merging ? 'Merging…' : 'Merge'}
              </Button>
            </>
          )}
        >
          <p className="text-sm text-muted">
            Its scores, room links, ratings, comments and tags move to{' '}
            {confirmTarget.name}, and it is then deleted. This cannot be undone.
          </p>
          {error && <p role="alert" className="text-sm ink-danger mt-3">{error}</p>}
        </Dialog>
      )}
    </Dialog>
  );
}
