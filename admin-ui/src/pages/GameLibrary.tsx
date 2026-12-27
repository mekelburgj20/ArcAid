import { useEffect, useState, useMemo } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import Papa from 'papaparse';
import { api } from '../lib/api';
import { useOptionalRoom } from '../contexts/RoomContext';
import { useToast } from '../components/Toast';
import NeonCard from '../components/NeonCard';
import NeonButton from '../components/NeonButton';
import LoadingState from '../components/LoadingState';
import StarRating from '../components/StarRating';
import RatingBadge from '../components/RatingBadge';
import CardStyleEditorSheet from '../components/scoreboard/CardStyleEditorSheet';
import GameInfoModal from '../components/GameInfoModal';
import AddGamePanel, { type ReadyGame } from '../components/addGame/AddGamePanel';
import PlatformChips from '../components/PlatformChips';
import AvailabilityChips from '../components/AvailabilityChips';
import RoomProposals from '../components/RoomProposals';
import { getPlatformDisplay, normalizePlatformList } from '../lib/platforms';
// ADR 0016 catalogue phase §6 — `global_games.platforms` is an ENGINE list, so
// catalogue chips render through the provenance helper the rest of the app
// already uses (`getLegacyPlatformLabel` handles BOTH vocabularies, which
// matters while a deploy is mid-rollout and rows exist in either shape). Room
// TAGS stay on `getPlatformDisplay`: they are free-form strings on the old
// axis, not engines, and folding them would claim a meaning they don't have.
import { getLegacyPlatformLabel } from '../lib/scoreProvenance';
import {
  catalogueTypeLabel, parseCatalogueType, type CatalogueType,
} from '../lib/catalogueType';
import { useGameInfo, versionLabel } from '../components/picks/gameInfo';
import { Select } from '../components/parts/Field';
import { rankName } from '../lib/searchRank';

interface GameRow {
  id?: string;
  name: string;
  display_name: string;
  manufacturer?: string | null;
  year?: number | null;
  /** The game's own kind: `pinball`, `video_game` or `arcade`. */
  type?: string;
  /** The tournament mode it plays in: arcade and video games are both `videogame`. */
  mode: string;
  platforms: string;
  /** C2.3: availability fact ids the server derived from `features`. */
  availability?: string[];
  atgames_variants?: string[];
  /** Per-room custom tags (room_game_tags). Variant-keyed via id. */
  room_tags?: string[];
  /** VPS catalogue metadata — searchable from the search bar. */
  designers?: string[];
  themes?: string[];
  table_authors?: string[];
  catalogue_aliases?: string[];
  catalogue_style_id?: string | null;
  style_header_disabled?: number;
  /** Catalogue art the card falls back to — the framing preview's image when
   *  the chosen style carries no background of its own. */
  image_url?: string | null;
}

const ROWS_PER_PAGE = 100;

const inputClass = "w-full px-3 py-2 bg-raised border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan transition-colors";

function parsePlatforms(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch { /* not JSON: fall back to the comma list below */ }
  return raw.split(',').map(t => t.trim()).filter(Boolean);
}

/**
 * When a row matched the search but the query doesn't appear in its name,
 * surface which field caused the match so admins aren't surprised when
 * "Attack" pulls in a medieval pinball because a table author is
 * "Franattack50". Returns null for the obvious case (name match) or no
 * query — in those cases the row needs no annotation.
 */
function getMatchReason(g: GameRow, query: string): { field: string; value: string } | null {
  if (!query) return null;
  const q = query.toLowerCase();
  if ((g.name || '').toLowerCase().includes(q)) return null;
  if ((g.display_name || '').toLowerCase().includes(q)) return null;
  if ((g.manufacturer || '').toLowerCase().includes(q)) {
    return { field: 'manufacturer', value: g.manufacturer! };
  }
  if (String(g.year || '').includes(q)) {
    return { field: 'year', value: String(g.year) };
  }
  const lists: Array<{ field: string; items: string[] | undefined }> = [
    { field: 'theme', items: g.themes },
    { field: 'designer', items: g.designers },
    { field: 'table author', items: g.table_authors },
    { field: 'alias', items: g.catalogue_aliases },
    { field: 'tag', items: g.room_tags },
  ];
  for (const { field, items } of lists) {
    const hit = (items ?? []).find(x => x.toLowerCase().includes(q));
    if (hit) return { field, value: hit };
  }
  if ((g.platforms || '').toLowerCase().includes(q)) {
    return { field: 'platform', value: g.platforms };
  }
  return null;
}

interface TournamentOption {
  id: string;
  name: string;
}

type SortKey = 'name' | 'mode' | 'platforms' | 'rating';
type SortDir = 'asc' | 'desc';

/**
 * Per-row tag editor. Renders existing tags as removable chips and lets the
 * admin add new tags via free-text input or by clicking a recently-used tag
 * from the room. Tags are normalized server-side; the displayed list is the
 * server's canonical response.
 */
function TagDialog({ game, existingTags, onAdd, onRemove, onClose }: {
  game: GameRow;
  existingTags: string[];
  onAdd: (tag: string) => Promise<void>;
  onRemove: (tag: string) => Promise<void>;
  onClose: () => void;
}) {
  const [input, setInput] = useState('');
  const tags = game.room_tags ?? [];
  const suggestions = existingTags.filter(t => !tags.includes(t)).slice(0, 8);

  const submit = async () => {
    const t = input.trim();
    if (!t) return;
    await onAdd(t);
    setInput('');
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-surface border border-border rounded-lg p-6 w-full max-w-md">
        <h2 className="font-display text-lg font-bold mb-1">Tag {game.name}</h2>
        {(game.manufacturer || game.year) && (
          <p className="text-xs text-faint mb-4">{[game.manufacturer, game.year].filter(Boolean).join(', ')}</p>
        )}
        {tags.length > 0 ? (
          <div className="flex flex-wrap gap-1 mb-3">
            {tags.map(t => (
              <span key={t} className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded bg-neon-amber/10 text-neon-amber border border-neon-amber/40">
                {getPlatformDisplay(t)}
                <button
                  onClick={() => onRemove(t)}
                  className="hover:text-primary -mr-0.5"
                  aria-label={`Remove tag ${t}`}
                >×</button>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-faint mb-3">No tags yet.</p>
        )}
        <div className="flex gap-2 mb-3">
          <input
            type="text"
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
            placeholder="e.g. WMS"
            maxLength={50}
            className="flex-1 px-3 py-1.5 bg-raised border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan"
            autoFocus
          />
          <NeonButton onClick={submit} disabled={!input.trim()}>Add</NeonButton>
        </div>
        {suggestions.length > 0 && (
          <div className="mb-3">
            <p className="text-xs text-faint mb-1">Existing tags in this room:</p>
            <div className="flex flex-wrap gap-1">
              {suggestions.map(t => (
                <button
                  key={t}
                  onClick={() => setInput(t)}
                  className="text-xs px-2 py-0.5 rounded border border-border text-muted hover:text-primary hover:border-border/80 transition-colors"
                >
                  {getPlatformDisplay(t)}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="flex justify-end">
          <NeonButton variant="ghost" onClick={onClose}>Done</NeonButton>
        </div>
      </div>
    </div>
  );
}

/** S23.4 — shape of `POST /:roomId/scores/import-csv-preview`. */
type ScoreImportBucket = 'ok' | 'needs_review' | 'error';
interface ScoreImportRowInput {
  game_name: string;
  player_name: string;
  score: string;
  date?: string;
  engine: string;
  device: string;
  photo_url?: string;
}
interface ScoreImportPreview {
  rows: Array<{
    index: number;
    input: ScoreImportRowInput;
    bucket: ScoreImportBucket;
    error?: string;
    candidates?: Array<{ id: string; name: string; manufacturer: string | null; year: number | null }>;
  }>;
  summary: Record<ScoreImportBucket, number> & { total: number };
}

/**
 * Bulk tag/untag dialog. Single tag string applied to (or removed from) all
 * selected games on commit; the add endpoint INSERT-OR-IGNOREs and the remove
 * endpoint deletes only what's there, so both directions are idempotent
 * (counted in the response but harmless).
 *
 * S23.5 — one component for both directions rather than a near-identical fork:
 * only the copy and the endpoint differ.
 */
function BulkTagDialog({ count, existingTags, mode = 'tag', onApply, onClose }: {
  count: number;
  existingTags: string[];
  mode?: 'tag' | 'untag';
  onApply: (tag: string) => Promise<void>;
  onClose: () => void;
}) {
  const [input, setInput] = useState('');
  const [applying, setApplying] = useState(false);
  const isUntag = mode === 'untag';

  const submit = async () => {
    if (!input.trim() || applying) return;
    setApplying(true);
    try {
      await onApply(input.trim());
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-surface border border-border rounded-lg p-6 w-full max-w-md">
        <h2 className="font-display text-lg font-bold mb-2">{isUntag ? 'Bulk Untag' : 'Bulk Tag'}</h2>
        <p className="text-muted text-sm mb-4">
          {isUntag ? (
            <>
              Remove a tag from <span className="text-primary font-medium">{count}</span> selected
              game{count !== 1 ? 's' : ''}. Games that don't carry the tag are left alone.
              Catalogue platforms are unaffected — only this room's own tags are removed.
            </>
          ) : (
            <>
              Apply a tag to <span className="text-primary font-medium">{count}</span> selected
              game{count !== 1 ? 's' : ''}. Tags appear alongside catalogue platforms and can be used
              in tournament platform rules (e.g. "Must be available on WMS").
            </>
          )}
        </p>
        <div className="flex gap-2 mb-3">
          <input
            type="text"
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
            placeholder="e.g. WMS"
            maxLength={50}
            className="flex-1 px-3 py-1.5 bg-raised border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan"
            autoFocus
            disabled={applying}
          />
        </div>
        {existingTags.length > 0 && (
          <div className="mb-3">
            <p className="text-xs text-faint mb-1">Existing tags in this room:</p>
            <div className="flex flex-wrap gap-1">
              {existingTags.map(t => (
                <button
                  key={t}
                  onClick={() => setInput(t)}
                  disabled={applying}
                  className="text-xs px-2 py-0.5 rounded border border-border text-muted hover:text-primary hover:border-border/80 transition-colors"
                >
                  {getPlatformDisplay(t)}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <NeonButton variant="ghost" onClick={onClose} disabled={applying}>Cancel</NeonButton>
          <NeonButton onClick={submit} disabled={!input.trim() || applying}>
            {applying ? 'Applying…' : `${isUntag ? 'Untag' : 'Tag'} ${count}`}
          </NeonButton>
        </div>
      </div>
    </div>
  );
}

/**
 * Renders [Prev] [1] [2] [3] ... [N] [Next]. Truncates the middle of the
 * page list with an ellipsis when the total is large; always shows page 1,
 * the last page, the current page, and the two neighbors of current.
 */
function Pagination({ page, totalPages, onPageChange, total, pageStart, pageEnd }: {
  page: number;
  totalPages: number;
  onPageChange: (p: number) => void;
  total: number;
  pageStart: number;
  pageEnd: number;
}) {
  if (totalPages <= 1) {
    return <p className="text-faint text-xs mt-3">{total} game{total !== 1 ? 's' : ''}</p>;
  }

  const pageNums: Array<number | 'ellipsis'> = [];
  const window = new Set<number>([1, totalPages, page, page - 1, page + 1]);
  for (let i = 1; i <= totalPages; i++) {
    if (window.has(i)) pageNums.push(i);
  }
  // Insert ellipsis where there's a gap.
  const withGaps: Array<number | 'ellipsis'> = [];
  for (let i = 0; i < pageNums.length; i++) {
    withGaps.push(pageNums[i]);
    const next = pageNums[i + 1];
    if (typeof next === 'number' && typeof pageNums[i] === 'number' && next - (pageNums[i] as number) > 1) {
      withGaps.push('ellipsis');
    }
  }

  const btnClass = (active: boolean, disabled: boolean) =>
    `text-xs px-2.5 py-1 rounded border transition-colors ${
      disabled ? 'border-border/40 text-faint cursor-not-allowed'
      : active ? 'bg-neon-cyan/15 border-neon-cyan text-neon-cyan'
      : 'border-border text-muted hover:text-primary hover:border-border/80'
    }`;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
      <p className="text-faint text-xs">
        Showing {pageStart + 1}–{pageEnd} of {total}
      </p>
      <div className="flex items-center gap-1">
        <button onClick={() => onPageChange(page - 1)} disabled={page <= 1} className={btnClass(false, page <= 1)}>
          Prev
        </button>
        {withGaps.map((p, i) =>
          p === 'ellipsis' ? (
            <span key={`e${i}`} className="px-1.5 text-faint text-xs">…</span>
          ) : (
            <button key={p} onClick={() => onPageChange(p)} className={btnClass(p === page, false)}>
              {p}
            </button>
          )
        )}
        <button onClick={() => onPageChange(page + 1)} disabled={page >= totalPages} className={btnClass(false, page >= totalPages)}>
          Next
        </button>
      </div>
    </div>
  );
}

function SortHeader({ label, sortKey, currentKey, currentDir, onSort }: {
  label: string; sortKey: SortKey; currentKey: SortKey; currentDir: SortDir; onSort: (k: SortKey) => void;
}) {
  const active = currentKey === sortKey;
  return (
    <button
      onClick={() => onSort(sortKey)}
      className="flex items-center gap-1 text-xs font-display font-bold uppercase tracking-wider text-muted hover:text-primary transition-colors cursor-pointer"
    >
      {label}
      <span className={`text-[10px] ${active ? 'text-neon-cyan' : 'text-faint'}`}>
        {active ? (currentDir === 'asc' ? '▲' : '▼') : '▲▼'}
      </span>
    </button>
  );
}

export default function GameLibrary() {
  const room = useOptionalRoom();
  const prefix = room ? `/rooms/${room.roomId}` : '';
  const { toast } = useToast();
  const [games, setGames] = useState<GameRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  // Bumped after a proposal is sent, so the room's own list reads again.
  const [proposalsVersion, setProposalsVersion] = useState(0);
  const [search, setSearch] = useState('');
  const [showPinball, setShowPinball] = useState(true);
  const [showVideoGame, setShowVideoGame] = useState(true);
  const [platformFilter, setPlatformFilter] = useState<Set<string>>(new Set());
  const [communityRatings, setCommunityRatings] = useState<Record<string, { avg_rating: number; rating_count: number }>>({});
  const [userRatings, setUserRatings] = useState<Record<string, number>>({});
  // Which game a dialog is for. The id says WHICH of two games with one name
  // (arcade and pinball "Galaga") the admin meant (C20.2.1).
  const [activateTarget, setActivateTarget] = useState<{ name: string; id?: string } | null>(null);
  const [tournaments, setTournaments] = useState<TournamentOption[]>([]);
  const [activatingFor, setActivatingFor] = useState<string | null>(null);

  // v2.4.0 — Pin to scoreboard
  const [pinTarget, setPinTarget] = useState<{ name: string; id?: string } | null>(null);
  const [pinOnIScored, setPinOnIScored] = useState(true);
  const [pinSubmitting, setPinSubmitting] = useState(false);

  /**
   * v2.124.0 (C3) — the card-art editor target. `StylePicker`'s "Select Art
   * Pack" modal is gone; this opens the SAME `CardStyleEditor` the admin
   * Leaderboard rail hosts, beside a synthetic card built from the room's real
   * scoreboard config. The stored FRAMING is not on the library list row (trap
   * #9 — only `GET .../game_library/:name/style` carries it), so the button
   * fetches it before opening; without that the editor would open at 100/50/50
   * and a plain Apply would silently reset a framed default.
   */
  const [styleTarget, setStyleTarget] = useState<
    { row: GameRow; bgZoom: number | null; bgPosX: number | null; bgPosY: number | null } | null
  >(null);

  // Sorting
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');

  // Pagination
  const [page, setPage] = useState(1);

  // Inline platform add
  const [showAddPlatform, setShowAddPlatform] = useState(false);
  const [newPlatformName, setNewPlatformName] = useState('');

  // Bulk select state — `selectedIds` keys on `global_game_id`.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Tag UX. `tagTarget` drives the per-row Tag dialog; `bulkTagOpen` drives
  // the bulk-tag dialog when selectedIds.size > 0.
  const [tagTarget, setTagTarget] = useState<GameRow | null>(null);
  const [infoTarget, setInfoTarget] = useState<GameRow | null>(null);
  const [bulkTagOpen, setBulkTagOpen] = useState(false);
  // S23.5 — the bulk-untag endpoint shipped in S22 with no FE caller.
  const [bulkUntagOpen, setBulkUntagOpen] = useState(false);
  const [bulkActivateOpen, setBulkActivateOpen] = useState(false);
  const [bulkPinOpen, setBulkPinOpen] = useState(false);

  type GlobalGameLite = {
    id: string; name: string; manufacturer?: string | null; year?: number | null; type: string; platforms?: string;
    status?: string; from_this_room?: boolean;
  };
  // CSV preview/commit flow. Post step 2: only submit_to_global decisions
  // matter; auto_link rows (already in catalogue) are skipped on commit.
  type PreviewBucket = 'auto_link' | 'auto_submit' | 'needs_review' | 'waiting' | 'refused';
  type PreviewRow = {
    index: number;
    input: { name: string; manufacturer?: string | null; year?: number | null; type: CatalogueType; platforms?: string[] };
    candidates: { exact: GlobalGameLite | null; possible: GlobalGameLite[] };
    bucket: PreviewBucket;
    suggestedDecision: 'submit_to_global' | null;
    /** Why a `refused` row cannot be imported. */
    error?: string;
  };
  const [csvPreview, setCsvPreview] = useState<{ rows: PreviewRow[]; summary: Record<PreviewBucket, number> & { total: number } } | null>(null);
  // Per-row decisions for needs_review entries; auto_submit uses suggestedDecision.
  const [csvDecisions, setCsvDecisions] = useState<Record<number, { decision: 'submit_to_global' }>>({});
  const [csvCommitting, setCsvCommitting] = useState(false);

  // S23.4 — bulk historical score import (separate flow from the game CSV
  // above; different columns, different endpoint, writes scores not games).
  const [scorePreview, setScorePreview] = useState<ScoreImportPreview | null>(null);
  const [scoreImporting, setScoreImporting] = useState(false);
  const [scoreCommitting, setScoreCommitting] = useState(false);

  const addPlatform = async () => {
    const name = newPlatformName.trim().toUpperCase();
    if (!name || !room) return;
    try {
      // Fetch current platforms, add new one, save back
      const settings = await api.get<Record<string, string>>(`/rooms/${room.roomId}/settings`);
      const existing: string[] = (() => { try { return JSON.parse(settings.PLATFORMS || '[]'); } catch { return []; } })();
      if (existing.includes(name)) {
        toast(`Platform "${name}" already exists`, 'error');
        return;
      }
      const updated = [...existing, name].sort();
      await api.post(`/rooms/${room.roomId}/settings`, { PLATFORMS: JSON.stringify(updated) });
      toast(`Platform "${name}" added`);
      setNewPlatformName('');
      setShowAddPlatform(false);
    } catch {
      toast('Failed to add platform', 'error');
    }
  };

  // The reads set state in their promise callbacks, after they answer (X8.2).
  const fetchGames = () => api.get<GameRow[]>(`${prefix}/game_library`)
    .then(rows => setGames(rows))
    .catch(() => { toast('Failed to load game library', 'error'); })
    .finally(() => setLoading(false));

  // C23.4.2 - by catalogue id: two games of one name are two rows here, each
  // with its own rating, and rating one never rates the other.
  const fetchRatings = () => api.get<{ games: Record<string, { avg_rating: number; rating_count: number }>; userGames: Record<string, number> }>(`${prefix}/ratings`)
    .then(data => {
      setCommunityRatings(data.games ?? {});
      setUserRatings(data.userGames ?? {});
    })
    .catch(() => { /* ratings are optional: the library shows without them */ });

  // The room's page of a name two games share is one of them, so either badge goes to its own game's page.
  const sharedNames = useMemo(() => {
    const seen = new Set<string>();
    return new Set(games.map(g => g.name.toLowerCase()).filter(n => seen.has(n) || !seen.add(n)));
  }, [games]);

  const handleRate = async (gameId: string, rating: number) => {
    try {
      const info = await api.post<{ avg_rating: number; rating_count: number; user_rating: number | null }>(`/global/games/${encodeURIComponent(gameId)}/rating`, { rating });
      setCommunityRatings(prev => ({ ...prev, [gameId]: { avg_rating: info.avg_rating, rating_count: info.rating_count } }));
      setUserRatings(prev => ({ ...prev, [gameId]: rating }));
    } catch (err) {
      // v2.86.0 — ratings now require a Discord/Google-linked identity
      // (requireDiscordUser). A password/local-admin token has no discordId
      // and gets rejected server-side with this exact message — surface a
      // clear reason instead of the generic failure toast.
      const message = err instanceof Error ? err.message : '';
      if (message === 'Discord login required') {
        toast('Discord or Google login required to rate', 'error');
      } else {
        toast('Failed to save rating', 'error');
      }
    }
  };

  const fetchTournaments = () => api.get<Array<TournamentOption & { is_active?: boolean | number }>>(`${prefix}/tournaments`)
    .then(rows => setTournaments(rows.filter(t => t.is_active)))
    .catch(() => { /* tournament list is optional: the picker stays empty */ });

  useEffect(() => { fetchGames(); fetchTournaments(); fetchRatings(); }, []);

  // C23.4.7: a game with several VPS tables may be started on one of them.
  const { loadTables, view: tablesOf } = useGameInfo();
  const [activateTable, setActivateTable] = useState('');
  const activateId = activateTarget?.id;
  useEffect(() => { if (activateId) void loadTables(activateId); }, [activateId, loadTables]);
  const versions = (activateId && tablesOf(activateId).tables) || [];

  const handleActivate = async (tournamentId: string) => {
    if (!activateTarget) return;
    setActivatingFor(tournamentId);
    try {
      const result = await api.post<{ iscoredStatus?: 'pending' | 'skipped' }>(
        `${prefix}/tournaments/${tournamentId}/activate-game`,
        { gameName: activateTarget.name, globalGameId: activateTarget.id, ...(activateTable ? { vpsTableId: activateTable } : {}) },
      );
      // The iScored board is built after the response (F10); a failure shows
      // on Room Admin -> Activity.
      toast(
        result?.iscoredStatus === 'pending'
          ? `${activateTarget.name} activated! Its iScored board is being created.`
          : `${activateTarget.name} activated!`,
        'success',
      );
      setActivateTarget(null);
    } catch (err) {
      toast((err as Error).message || 'Failed to activate game', 'error');
    } finally {
      setActivatingFor(null);
    }
  };

  const handlePin = async () => {
    if (!pinTarget || !room) return;
    setPinSubmitting(true);
    try {
      const result = await api.post<{ iscoredStatus: 'created' | 'failed' | 'skipped' }>(
        `/rooms/${room.roomId}/games/pin`,
        { gameName: pinTarget.name, globalGameId: pinTarget.id, createOnIScored: pinOnIScored },
      );
      if (result.iscoredStatus === 'failed') {
        toast(`${pinTarget.name} pinned, but its iScored board could not be made. Try again from Game States.`, 'success');
      } else if (result.iscoredStatus === 'skipped' && pinOnIScored) {
        toast(`${pinTarget.name} pinned. No iScored board was made: check the room's iScored sign-in.`, 'success');
      } else {
        toast(`${pinTarget.name} pinned. It is listed in Game States.`, 'success');
      }
      setPinTarget(null);
      setPinOnIScored(true);
    } catch (err) {
      toast((err as Error).message || 'Failed to pin game', 'error');
    } finally {
      setPinSubmitting(false);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: async (results) => {
        try {
          // v2.5.0: shape rows to match GameProposalSchema (name + optional
          // mfg/year/type/platforms). Legacy CSVs may still have a
          // `tournament_types` column where modern ones use `platforms`.
          const unknownTypes = new Set<string>();
          const games = (results.data as Record<string, string>[]).map(row => {
            const platformsRaw = row.platforms || row.tournament_types || '';
            const platforms = platformsRaw ? parsePlatforms(platformsRaw) : [];
            const yearStr = row.year || '';
            const yearNum = yearStr.trim() ? parseInt(yearStr, 10) : undefined;
            // Blank means pinball; a word that names no type is refused below,
            // not filed as pinball.
            const typeText = (row.type || row.mode || '').trim();
            const type = typeText ? parseCatalogueType(typeText) : 'pinball';
            if (!type && (row.name || '').trim()) unknownTypes.add(typeText);
            return {
              name: (row.name || '').trim(),
              type: type ?? 'pinball',
              manufacturer: row.manufacturer?.trim() || undefined,
              year: Number.isFinite(yearNum) ? yearNum : undefined,
              platforms: platforms.length ? platforms : undefined,
            };
          }).filter(g => g.name);
          if (games.length === 0) {
            toast('CSV had no usable rows', 'error');
            return;
          }
          if (unknownTypes.size > 0) {
            toast(`The mode column must be pinball, videogame or arcade. This file also has: ${[...unknownTypes].join(', ')}`, 'error');
            return;
          }
          // Run dedup preview server-side. The FE keeps the response and the
          // user's per-row decisions in memory; commit replays them as a JSON array.
          const preview = await api.post<{ rows: PreviewRow[]; summary: Record<PreviewBucket, number> & { total: number } }>(
            `${prefix}/game_library/import-csv-preview`, { games },
          );
          // Pre-seed decisions for auto-submit rows. auto_link rows are
          // already in the catalogue (which IS the library) — nothing to commit.
          const seeded: Record<number, { decision: 'submit_to_global' }> = {};
          for (const r of preview.rows) {
            if (r.bucket === 'auto_submit') {
              seeded[r.index] = { decision: 'submit_to_global' };
            }
          }
          setCsvPreview(preview);
          setCsvDecisions(seeded);
          toast(`Preview ready: ${preview.summary.total} rows`, 'success');
        } catch (err) {
          toast((err as Error).message || 'Preview failed', 'error');
        } finally {
          setImporting(false);
          e.target.value = '';
        }
      }
    });
  };

  // Commit the previewed CSV. Only auto_submit + needs_review rows the user
  // marked submit_to_global are sent; auto_link rows are already in the
  // catalogue and there's nothing to add.
  const commitCsvPreview = async () => {
    if (!csvPreview) return;
    const ready = csvPreview.rows
      .map(r => {
        const d = csvDecisions[r.index];
        if (!d) return null;
        return { input: r.input, decision: d.decision };
      })
      .filter(Boolean) as Array<{ input: PreviewRow['input']; decision: 'submit_to_global' }>;
    if (ready.length === 0) {
      toast('Nothing to submit — auto-link rows are already in the catalogue', 'error');
      return;
    }
    setCsvCommitting(true);
    try {
      const result = await api.post<{ ok: boolean; counts: { submitted_pending: number; errors: number }; errors?: Array<{ index: number; error: string }> }>(
        `${prefix}/game_library/import-csv-commit`, { games: ready },
      );
      const { counts } = result;
      const summary = `${counts.submitted_pending} pending` + (counts.errors ? ` · ${counts.errors} failed: ${result.errors?.[0]?.error ?? 'unknown problem'}` : '');
      toast(summary, counts.errors ? 'error' : 'success');
      setCsvPreview(null);
      setCsvDecisions({});
      setProposalsVersion(v => v + 1);
    } catch (err) {
      toast((err as Error).message || 'Commit failed', 'error');
    } finally {
      setCsvCommitting(false);
    }
  };

  const downloadTemplate = () => {
    const headers = ['name','manufacturer','year','mode','platforms'];
    const csv = headers.join(',') + '\n"Medieval Madness","Williams","1997","pinball","vpx,fp"'
      + '\n"Pac-Man","Namco","1980","arcade","arcade"';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'arcaid_games_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  // --- S23.4: bulk historical score import -------------------------------
  // Same client-parse shape as the game CSV above: PapaParse in-browser, POST
  // JSON for a read-only preview, hold the response in memory, replay the `ok`
  // rows on commit. Imported scores land as historical room scores — they are
  // NOT attached to any running tournament and never reach the Global
  // Scoreboard (see the server route's block comment for why).
  const handleScoreFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setScoreImporting(true);
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: async (results) => {
        try {
          const rows = (results.data as Record<string, string>[])
            .map(row => ({
              game_name: (row.game_name || '').trim(),
              player_name: (row.player_name || '').trim(),
              score: (row.score || '').trim(),
              date: row.date?.trim() || undefined,
              engine: (row.engine || '').trim(),
              device: (row.device || '').trim(),
              photo_url: row.photo_url?.trim() || undefined,
            }))
            .filter(r => r.game_name && r.player_name && r.score);
          if (rows.length === 0) {
            toast('CSV had no usable rows', 'error');
            return;
          }
          const preview = await api.post<ScoreImportPreview>(
            `${prefix}/scores/import-csv-preview`, { rows },
          );
          setScorePreview(preview);
          toast(`Preview ready: ${preview.summary.total} rows`, 'success');
        } catch (err) {
          toast((err as Error).message || 'Preview failed', 'error');
        } finally {
          setScoreImporting(false);
          e.target.value = '';
        }
      },
    });
  };

  // Only `ok` rows are sent. The server re-resolves each one anyway (drift
  // guard), so anything that went ambiguous since the preview is reported
  // per-row rather than failing the batch.
  const commitScorePreview = async () => {
    if (!scorePreview) return;
    const ready = scorePreview.rows.filter(r => r.bucket === 'ok').map(r => r.input);
    if (ready.length === 0) {
      toast('No importable rows in this preview', 'error');
      return;
    }
    setScoreCommitting(true);
    try {
      const result = await api.post<{
        ok: boolean;
        counts: { imported: number; skipped: number; errors: number };
        errors?: Array<{ index: number; error: string }>;
      }>(`${prefix}/scores/import-csv-commit`, { rows: ready });
      const { counts } = result;
      const parts = [`${counts.imported} imported`];
      if (counts.skipped) parts.push(`${counts.skipped} skipped`);
      if (counts.errors) parts.push(`${counts.errors} failed`);
      toast(parts.join(' · '), counts.errors ? 'error' : 'success');
      setScorePreview(null);
    } catch (err) {
      toast((err as Error).message || 'Commit failed', 'error');
    } finally {
      setScoreCommitting(false);
    }
  };

  const downloadScoreTemplate = () => {
    const headers = ['game_name','player_name','score','date','engine','device','photo_url'];
    const csv = headers.join(',')
      + '\n"Medieval Madness","Alice","12345678","2026-01-15","vpx","pc",""';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'arcaid_scores_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  /**
   * C20.2.1: a game picked or added in the panel can be used now. The list is
   * searched for it, so it is on screen whatever page it sorts to, with its
   * Activate and Pin buttons.
   */
  const handleGameReady = (game: ReadyGame) => {
    setSearch(game.name);
    fetchGames();
  };

  // v2.5.1: alias-fold + dedupe before building the filter pill row, so
  // legacy mixed-case data (`VPX` / `vpx`) and aliases (`FX3` /
  // `pinball_fx_classic`) collapse to one chip per real platform.
  // v2.6.x: room-tag chips (per-game custom platforms, ADR 0008) join the
  // pill row so admins can filter by them too.
  const allPlatforms = useMemo(() => {
    const fromCatalogue = games.flatMap(g => parsePlatforms(g.platforms));
    const fromTags = games.flatMap(g => g.room_tags ?? []);
    return normalizePlatformList([...fromCatalogue, ...fromTags]).sort();
  }, [games]);


  const togglePlatform = (p: string) => {
    setPlatformFilter(prev => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p); else next.add(p);
      return next;
    });
  };

  // Search parser: extract a `YYYY-YYYY` year-range token (with optional
  // whitespace around the hyphen) and treat the rest as a plain substring
  // query. Both clauses AND together. Strict pattern (4-digit years in
  // [1900, 2100]) so we don't accidentally consume a hyphen inside a real
  // game title.
  const parsedSearch = useMemo(() => {
    const raw = search.trim();
    if (!raw) return { minYear: null as number | null, maxYear: null as number | null, text: '' };
    const m = raw.match(/(?:^|\s)(\d{4})\s*-\s*(\d{4})(?=\s|$)/);
    if (m) {
      const a = parseInt(m[1], 10);
      const b = parseInt(m[2], 10);
      if (a >= 1900 && a <= 2100 && b >= 1900 && b <= 2100) {
        const remainder = (raw.slice(0, m.index ?? 0) + raw.slice((m.index ?? 0) + m[0].length)).trim();
        return { minYear: Math.min(a, b), maxYear: Math.max(a, b), text: remainder };
      }
    }
    return { minYear: null, maxYear: null, text: raw };
  }, [search]);

  const filteredGames = games.filter(g => {
    if (!showPinball && (g.mode || 'pinball') === 'pinball') return false;
    if (!showVideoGame && g.mode === 'videogame') return false;
    if (platformFilter.size > 0) {
      // Normalize the game's platforms before comparing — handles mixed-case
      // pre-089 data without forcing the filter to match all variants. Room
      // tags participate in the same filter dimension (ADR 0008).
      const gPlats = normalizePlatformList([
        ...parsePlatforms(g.platforms),
        ...(g.room_tags ?? []),
      ]);
      if (!gPlats.some(p => platformFilter.has(p))) return false;
    }
    if (parsedSearch.minYear !== null && parsedSearch.maxYear !== null) {
      if (g.year == null || g.year < parsedSearch.minYear || g.year > parsedSearch.maxYear) return false;
    }
    if (parsedSearch.text) {
      const q = parsedSearch.text.toLowerCase();
      // Plain substring search across every metadata field a user might
      // reasonably know. Multi-word queries naturally disambiguate
      // ("Williams Electronics" vs designer "Steve Williams").
      const hay = [
        g.name,
        g.manufacturer || '',
        String(g.year || ''),
        g.platforms || '',
        ...(g.room_tags ?? []),
        ...(g.designers ?? []),
        ...(g.themes ?? []),
        ...(g.table_authors ?? []),
        ...(g.catalogue_aliases ?? []),
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  /**
   * The label the platforms column actually shows first — `engines[0]` folded
   * to its display name. `'￿'` for an empty list parks "None" at the end
   * of an ascending sort instead of the top.
   */
  const primaryEngineLabel = (raw: string | null | undefined): string => {
    const first = normalizePlatformList(parsePlatforms(raw || ''))[0];
    return first ? getLegacyPlatformLabel(first, false) : '￿';
  };

  // Sorted games. localeCompare uses { sensitivity: 'base' } so the FE order
  // matches the server's `COLLATE NOCASE` (case-insensitive). Variants of a
  // shared name fall back to (year, manufacturer) so e.g. all "Carnival"
  // entries render adjacent and oldest-first.
  const sortedGames = useMemo(() => {
    const sorted = [...filteredGames];
    const cmpStr = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
    // Search-relevance work package (2026-08-13): when there's search text,
    // relevance tier leads (always ascending — nearest-exact-match first
    // regardless of column sort direction), and the user's chosen column
    // sort breaks ties WITHIN a tier. No search text → byte-identical to
    // the pre-existing column-only sort below.
    const searchText = parsedSearch.text.trim();
    sorted.sort((a, b) => {
      if (searchText) {
        const rankDiff = rankName(a.name, searchText) - rankName(b.name, searchText);
        if (rankDiff !== 0) return rankDiff;
      }
      let cmp = 0;
      switch (sortKey) {
        case 'name':
          cmp = cmpStr(a.name, b.name);
          if (cmp === 0) cmp = (a.year ?? 9999) - (b.year ?? 9999);
          if (cmp === 0) cmp = cmpStr(a.manufacturer || '', b.manufacturer || '');
          break;
        case 'mode':
          cmp = cmpStr(catalogueTypeLabel(a.type), catalogueTypeLabel(b.type));
          if (cmp === 0) cmp = cmpStr(a.name, b.name);
          break;
        case 'platforms':
          // ADR 0016 catalogue phase §6 (hazard H-E) — sort on the FIRST
          // engine's display label, not the raw JSON string. The old comparator
          // compared `'["vpx","vpxs"]'` against `'["atgames"]'` character by
          // character, so the leading `[` and `"` did nothing, the order
          // followed whatever the importer happened to write first, and the
          // column sorted by a value the user could not see. Empty lists sort
          // last rather than first, where "None" belongs.
          cmp = cmpStr(primaryEngineLabel(a.platforms), primaryEngineLabel(b.platforms));
          if (cmp === 0) cmp = cmpStr(a.name, b.name);
          break;
        case 'rating': {
          const ra = communityRatings[a.id ?? '']?.avg_rating ?? 0;
          const rb = communityRatings[b.id ?? '']?.avg_rating ?? 0;
          cmp = ra - rb;
          if (cmp === 0) cmp = cmpStr(a.name, b.name);
          break;
        }
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }, [filteredGames, sortKey, sortDir, communityRatings, parsedSearch.text]);

  // Reset to page 1 whenever the filtered/sorted set changes shape.
  const listShapeChanged = useDepsChanged([search, showPinball, showVideoGame, platformFilter, sortKey, sortDir]);
  if (listShapeChanged) setPage(1);

  const toggleSelected = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const togglePageSelectAll = (rows: GameRow[]) => {
    setSelectedIds(prev => {
      const allOnPageSelected = rows.every(r => r.id && prev.has(r.id));
      const next = new Set(prev);
      for (const r of rows) {
        if (!r.id) continue;
        if (allOnPageSelected) next.delete(r.id);
        else next.add(r.id);
      }
      return next;
    });
  };

  const clearSelection = () => setSelectedIds(new Set());

  const totalPages = Math.max(1, Math.ceil(sortedGames.length / ROWS_PER_PAGE));
  const currentPage = Math.min(page, totalPages);
  const pageStart = (currentPage - 1) * ROWS_PER_PAGE;
  const pageRows = sortedGames.slice(pageStart, pageStart + ROWS_PER_PAGE);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  // Bulk-tag handler — single API call (server-side INSERT OR IGNORE per id).
  const handleBulkTag = async (tag: string) => {
    if (!room || selectedIds.size === 0 || !tag.trim()) return;
    try {
      const res = await api.post<{ added: number }>(`${prefix}/games/bulk-tag`, {
        globalGameIds: [...selectedIds], tag: tag.trim(),
      });
      toast(`Tagged ${res.added} game${res.added !== 1 ? 's' : ''}`, 'success');
      setBulkTagOpen(false);
      clearSelection();
      fetchGames();
    } catch (err) {
      toast((err as Error).message || 'Failed to apply tag', 'error');
    }
  };

  // S23.5 — bulk-untag counterpart. Same single-call shape; the server deletes
  // only the (room, game, tag) rows that exist, so a tag not present is a no-op.
  const handleBulkUntag = async (tag: string) => {
    if (!room || selectedIds.size === 0 || !tag.trim()) return;
    try {
      const res = await api.post<{ removed: number }>(`${prefix}/games/bulk-untag`, {
        globalGameIds: [...selectedIds], tag: tag.trim(),
      });
      toast(`Removed tag from ${res.removed} game${res.removed !== 1 ? 's' : ''}`, 'success');
      setBulkUntagOpen(false);
      clearSelection();
      fetchGames();
    } catch (err) {
      toast((err as Error).message || 'Failed to remove tag', 'error');
    }
  };

  // Per-row tag add/remove. Reuses single-game endpoints; updates state from
  // the server response so the chip list mirrors persistence.
  const handleAddTagToGame = async (g: GameRow, tag: string) => {
    if (!room || !g.id || !tag.trim()) return;
    try {
      const res = await api.post<{ tags: string[] }>(`${prefix}/games/${g.id}/tags`, { tag: tag.trim() });
      setGames(prev => prev.map(x => x.id === g.id ? { ...x, room_tags: res.tags } : x));
      setTagTarget(prev => prev && prev.id === g.id ? { ...prev, room_tags: res.tags } : prev);
    } catch (err) {
      toast((err as Error).message || 'Failed to add tag', 'error');
    }
  };

  const handleRemoveTagFromGame = async (g: GameRow, tag: string) => {
    if (!room || !g.id || !tag) return;
    try {
      const res = await api.delete<{ tags: string[] }>(`${prefix}/games/${g.id}/tags/${encodeURIComponent(tag)}`);
      setGames(prev => prev.map(x => x.id === g.id ? { ...x, room_tags: res.tags } : x));
      setTagTarget(prev => prev && prev.id === g.id ? { ...prev, room_tags: res.tags } : prev);
    } catch (err) {
      toast((err as Error).message || 'Failed to remove tag', 'error');
    }
  };

  // Bulk activate: loop the existing single-game endpoint with light
  // concurrency (5 in flight) and a per-game best-effort summary.
  const handleBulkActivate = async (tournamentId: string) => {
    if (!room || selectedIds.size === 0) return;
    const idToName = new Map(games.filter(g => g.id).map(g => [g.id!, g.name]));
    const picked = [...selectedIds].flatMap(id => idToName.has(id) ? [{ id, name: idToName.get(id)! }] : []);
    let ok = 0, fail = 0;
    const queue = [...picked];
    const worker = async () => {
      while (queue.length) {
        const g = queue.shift()!;
        try {
          await api.post(`${prefix}/tournaments/${tournamentId}/activate-game`, { gameName: g.name, globalGameId: g.id });
          ok++;
        } catch {
          fail++;
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker()]);
    toast(`Activated ${ok} game${ok !== 1 ? 's' : ''}${fail ? ` · ${fail} failed` : ''}`, fail ? 'error' : 'success');
    setBulkActivateOpen(false);
    clearSelection();
  };

  // Bulk pin: same loop pattern. UNIQUE-pinned-per-room collisions surface as
  // failures in the summary rather than blocking the rest of the batch.
  const handleBulkPin = async (createOnIScored: boolean) => {
    if (!room || selectedIds.size === 0) return;
    const idToName = new Map(games.filter(g => g.id).map(g => [g.id!, g.name]));
    const picked = [...selectedIds].flatMap(id => idToName.has(id) ? [{ id, name: idToName.get(id)! }] : []);
    let ok = 0, fail = 0;
    const queue = [...picked];
    const worker = async () => {
      while (queue.length) {
        const g = queue.shift()!;
        try {
          await api.post(`${prefix}/games/pin`, { gameName: g.name, globalGameId: g.id, createOnIScored });
          ok++;
        } catch {
          fail++;
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker()]);
    toast(`Pinned ${ok} game${ok !== 1 ? 's' : ''}${fail ? ` · ${fail} failed (already pinned?)` : ''}`, fail ? 'error' : 'success');
    setBulkPinOpen(false);
    clearSelection();
  };

  if (loading) return <LoadingState message="Loading game library..." />;

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
        <h1 className="font-display text-2xl font-bold">Game Library</h1>
        <div className="flex flex-wrap gap-2 items-center">
          <NeonButton onClick={() => setShowAddForm(!showAddForm)}>
            {showAddForm ? 'Close' : 'Add Game'}
          </NeonButton>
          <label htmlFor="csv-upload" className="cursor-pointer">
            <input type="file" accept=".csv" onChange={handleFileUpload} className="hidden" id="csv-upload" disabled={importing} />
            <span className={`
              inline-flex items-center justify-center gap-2 px-4 py-2 rounded border text-sm font-medium
              transition-all duration-200 cursor-pointer
              bg-raised text-muted border-border hover:text-primary hover:border-border-glow
              ${importing ? 'opacity-40 cursor-not-allowed' : ''}
            `}>
              {importing ? 'Importing...' : 'Import CSV'}
            </span>
          </label>
          {/* S23.4 — bulk historical score import, deliberately next to the
              library CSV import since it's the same parse-preview-commit ritual. */}
          {room && (
            <label htmlFor="score-csv-upload" className="cursor-pointer">
              <input type="file" accept=".csv" onChange={handleScoreFileUpload} className="hidden" id="score-csv-upload" disabled={scoreImporting} />
              <span className={`
                inline-flex items-center justify-center gap-2 px-4 py-2 rounded border text-sm font-medium
                transition-all duration-200 cursor-pointer
                bg-raised text-muted border-border hover:text-primary hover:border-border-glow
                ${scoreImporting ? 'opacity-40 cursor-not-allowed' : ''}
              `}>
                {scoreImporting ? 'Importing...' : 'Import Scores'}
              </span>
            </label>
          )}
          <div className="flex-1" />
          <NeonButton variant="ghost" onClick={downloadTemplate}>CSV Template</NeonButton>
          {room && (
            <NeonButton variant="ghost" onClick={downloadScoreTemplate}>Scores Template</NeonButton>
          )}
        </div>
      </div>

      {/* S23.4 — score-import preview. Nothing is written until Import is
          clicked; `needs_review` and `error` rows are excluded from the commit. */}
      {scorePreview && (
        <NeonCard glowColor="cyan" className="mb-4 border-l-2 border-l-neon-cyan" title={`Score Import Preview · ${scorePreview.summary.total} rows`}>
          <div className="grid grid-cols-3 gap-3 mb-4 text-center text-xs">
            <div>
              <div className="text-neon-green font-display text-lg">{scorePreview.summary.ok}</div>
              <div className="text-faint">ready to import</div>
            </div>
            <div>
              <div className="text-neon-amber font-display text-lg">{scorePreview.summary.needs_review}</div>
              <div className="text-faint">ambiguous game name</div>
            </div>
            <div>
              <div className="text-red-400 font-display text-lg">{scorePreview.summary.error}</div>
              <div className="text-faint">not importable</div>
            </div>
          </div>

          {(scorePreview.summary.needs_review > 0 || scorePreview.summary.error > 0) && (
            <div className="mb-4 max-h-64 overflow-y-auto border border-border rounded">
              <table className="w-full text-xs">
                <thead className="bg-raised sticky top-0">
                  <tr className="text-faint text-left">
                    <th className="px-2 py-1.5 font-medium">Row</th>
                    <th className="px-2 py-1.5 font-medium">Game</th>
                    <th className="px-2 py-1.5 font-medium">Player</th>
                    <th className="px-2 py-1.5 font-medium">Problem</th>
                  </tr>
                </thead>
                <tbody>
                  {scorePreview.rows.filter(r => r.bucket !== 'ok').map(r => (
                    <tr key={r.index} className="border-t border-border">
                      <td className="px-2 py-1.5 text-faint">{r.index + 1}</td>
                      <td className="px-2 py-1.5 text-primary">{r.input.game_name}</td>
                      <td className="px-2 py-1.5 text-muted">{r.input.player_name}</td>
                      <td className={`px-2 py-1.5 ${r.bucket === 'error' ? 'text-red-400' : 'text-neon-amber'}`}>
                        {r.error || (r.bucket === 'needs_review' ? 'Ambiguous game name' : 'Not importable')}
                        {r.candidates && r.candidates.length > 0 && (
                          <span className="text-faint">
                            {' — '}{r.candidates.map(c => `${c.name}${c.manufacturer ? ` (${c.manufacturer}${c.year ? ` ${c.year}` : ''})` : ''}`).join(' · ')}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="text-faint text-xs mb-3">
            Imported scores are recorded as historical room scores. They appear on this room's
            scores and game pages, are <span className="text-muted">not</span> attached to any
            running tournament, and are not posted to the global Arcaid scoreboard.
          </p>

          <div className="flex justify-end gap-2">
            <NeonButton variant="ghost" onClick={() => setScorePreview(null)} disabled={scoreCommitting}>Cancel</NeonButton>
            <NeonButton onClick={commitScorePreview} disabled={scoreCommitting || scorePreview.summary.ok === 0}>
              {scoreCommitting ? 'Importing…' : `Import ${scorePreview.summary.ok} score${scorePreview.summary.ok !== 1 ? 's' : ''}`}
            </NeonButton>
          </div>
        </NeonCard>
      )}

      {showAddForm && room && (
        <AddGamePanel
          roomId={room.roomId}
          onReady={handleGameReady}
          onSent={() => setProposalsVersion(v => v + 1)}
          onActivate={setActivateTarget}
          onPin={g => { setPinTarget(g); setPinOnIScored(true); }}
          onStartOver={() => setSearch('')}
          onClose={() => setShowAddForm(false)}
        />
      )}

      {room && <RoomProposals roomId={room.roomId} refresh={proposalsVersion} />}

      {/* v2.5.0: CSV preview panel — categorized rows + per-row decision UI. */}
      {csvPreview && (
        <NeonCard glowColor="cyan" className="mb-4 border-l-2 border-l-neon-cyan" title={`CSV Preview · ${csvPreview.summary.total} rows`}>
          <div className="grid grid-cols-3 gap-3 mb-4 text-sm">
            <div className="bg-raised/50 px-3 py-2 rounded">
              <div className="text-faint text-xs uppercase tracking-wider">Auto-link</div>
              <div className="text-neon-green font-display text-lg">{csvPreview.summary.auto_link}</div>
            </div>
            <div className="bg-raised/50 px-3 py-2 rounded">
              <div className="text-faint text-xs uppercase tracking-wider">Auto-submit</div>
              <div className="text-neon-cyan font-display text-lg">{csvPreview.summary.auto_submit}</div>
            </div>
            <div className="bg-raised/50 px-3 py-2 rounded">
              <div className="text-faint text-xs uppercase tracking-wider">Needs review</div>
              <div className="text-neon-amber font-display text-lg">{csvPreview.summary.needs_review}</div>
            </div>
          </div>

          {csvPreview.summary.waiting > 0 && (
            <div className="mb-4 text-sm">
              <p className="text-muted mb-1">Already waiting for approval, nothing to send:</p>
              <p className="text-primary">{csvPreview.rows.filter(r => r.bucket === 'waiting').map(r => r.input.name).join(', ')}</p>
            </div>
          )}

          {csvPreview.summary.refused > 0 && (
            <div className="mb-4 text-sm">
              <p className="ink-danger mb-1">These rows cannot be imported. Fix them in the file and import it again:</p>
              <ul className="space-y-1">
                {csvPreview.rows.filter(r => r.bucket === 'refused').map(r => (
                  <li key={r.index} className="text-muted">
                    <span className="text-primary font-medium">{r.input.name}</span>: {r.error}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {csvPreview.summary.needs_review > 0 && (
            <div className="mb-4">
              <p className="text-xs text-muted mb-2">Pick a decision for each ambiguous row:</p>
              <div className="space-y-2">
                {csvPreview.rows.filter(r => r.bucket === 'needs_review').map(r => {
                  const decision = csvDecisions[r.index];
                  return (
                    <div key={r.index} className="bg-raised/50 px-3 py-2 rounded text-sm">
                      <div className="font-medium text-primary mb-2">{r.input.name}</div>
                      <div className="text-xs text-faint mb-2">Possible duplicates already in catalogue:</div>
                      <div className="space-y-1 mb-2">
                        {r.candidates.possible.map(p => (
                          <div key={p.id} className="px-2 py-1 rounded border border-border text-xs text-muted">
                            {p.name}
                            {(p.manufacturer || p.year) && <span className="text-faint ml-2">({[p.manufacturer, p.year].filter(Boolean).join(', ')})</span>}
                          </div>
                        ))}
                      </div>
                      <div className="flex gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => setCsvDecisions(prev => ({ ...prev, [r.index]: { decision: 'submit_to_global' } }))}
                          className={`text-xs px-2 py-1 rounded border transition-colors ${
                            decision?.decision === 'submit_to_global'
                              ? 'bg-neon-cyan/15 border-neon-cyan text-neon-cyan'
                              : 'border-border text-muted hover:text-primary hover:border-border/80'
                          }`}
                        >
                          Submit as new (pending)
                        </button>
                        <button
                          type="button"
                          onClick={() => setCsvDecisions(prev => { const n = { ...prev }; delete n[r.index]; return n; })}
                          className="text-xs px-2 py-1 rounded border border-border text-faint hover:text-muted transition-colors"
                        >
                          Skip
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex gap-2 flex-wrap">
            <NeonButton onClick={commitCsvPreview} disabled={csvCommitting}>
              {csvCommitting ? 'Importing…' : `Import ${Object.keys(csvDecisions).length} rows`}
            </NeonButton>
            <NeonButton variant="ghost" onClick={() => { setCsvPreview(null); setCsvDecisions({}); }} disabled={csvCommitting}>
              Cancel
            </NeonButton>
          </div>
        </NeonCard>
      )}

      <NeonCard>
        <div className="flex flex-wrap items-end gap-3 sm:gap-4 mb-4">
          <div className="flex flex-col">
            <input
              type="text" placeholder="Search games..." value={search} onChange={e => setSearch(e.target.value)}
              className={`${inputClass} max-w-sm`}
              title="Substring match across name, manufacturer, year, designers, themes, table authors, aliases, platforms, and room tags. Use a year range like 2001-2020."
            />
            <p className="text-[11px] text-faint mt-1">
              Searches name, manufacturer, year, designers, themes, table authors, aliases, platforms, and room tags. Year range: <code className="px-1 py-px rounded bg-raised text-muted">2001-2020</code>.
            </p>
            {(parsedSearch.minYear !== null || parsedSearch.text !== search.trim()) && (
              <p className="text-[11px] text-neon-cyan mt-1">
                {parsedSearch.minYear !== null && (
                  <span>Year {parsedSearch.minYear}–{parsedSearch.maxYear}</span>
                )}
                {parsedSearch.minYear !== null && parsedSearch.text && <span className="text-faint"> · </span>}
                {parsedSearch.text && (
                  <span>matching "<span className="text-primary">{parsedSearch.text}</span>"</span>
                )}
              </p>
            )}
          </div>
          <label className="flex items-center gap-1.5 text-sm text-muted cursor-pointer">
            <input type="checkbox" checked={showPinball} onChange={e => setShowPinball(e.target.checked)} className="accent-neon-amber" />
            Pinball
          </label>
          <label className="flex items-center gap-1.5 text-sm text-muted cursor-pointer">
            <input type="checkbox" checked={showVideoGame} onChange={e => setShowVideoGame(e.target.checked)} className="accent-neon-cyan" />
            Video Games
          </label>
        </div>
        {(allPlatforms.length > 0 || room) && (
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            <span className="text-xs font-display uppercase tracking-wider text-muted">Platforms:</span>
            {allPlatforms.map(p => (
              <button
                key={p}
                onClick={() => togglePlatform(p)}
                className={`text-xs px-2 py-0.5 rounded border transition-colors ${
                  platformFilter.has(p)
                    ? 'bg-neon-cyan/20 text-neon-cyan border-neon-cyan/60'
                    : 'bg-transparent text-muted border-border hover:border-neon-cyan/40 hover:text-primary'
                }`}
              >
                {getPlatformDisplay(p)}
              </button>
            ))}
            {platformFilter.size > 0 && (
              <button onClick={() => setPlatformFilter(new Set())} className="text-xs text-faint hover:text-primary underline">
                Clear
              </button>
            )}
            {room && !showAddPlatform && (
              <button
                onClick={() => setShowAddPlatform(true)}
                className="text-xs px-1.5 py-0.5 rounded border border-dashed border-border hover:border-neon-cyan/40 text-faint hover:text-neon-cyan transition-colors"
                title="Add platform"
              >
                +
              </button>
            )}
            {showAddPlatform && (
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={newPlatformName}
                  onChange={e => setNewPlatformName(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') addPlatform(); if (e.key === 'Escape') { setShowAddPlatform(false); setNewPlatformName(''); } }}
                  placeholder="e.g. VPXS"
                  className="text-xs px-2 py-0.5 rounded border border-border bg-deep text-primary w-20 focus:border-neon-cyan/60 outline-none"
                  autoFocus
                />
                <button onClick={addPlatform} className="text-xs text-neon-cyan hover:text-neon-cyan/80">Add</button>
                <button onClick={() => { setShowAddPlatform(false); setNewPlatformName(''); }} className="text-xs text-faint hover:text-primary">Cancel</button>
              </div>
            )}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-border">
                {room && (
                  <th className="px-3 py-3 text-left w-8">
                    <input
                      type="checkbox"
                      aria-label="Select all on this page"
                      checked={pageRows.length > 0 && pageRows.every(r => r.id && selectedIds.has(r.id))}
                      onChange={() => togglePageSelectAll(pageRows)}
                      className="accent-neon-cyan cursor-pointer"
                    />
                  </th>
                )}
                <th className="px-4 py-3 text-left">
                  <SortHeader label="Game" sortKey="name" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                </th>
                <th className="px-4 py-3 text-left">
                  <SortHeader label="Type" sortKey="mode" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                </th>
                <th className="px-4 py-3 text-left">
                  <SortHeader label="Platforms" sortKey="platforms" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                </th>
                {room && (
                  <th className="px-4 py-3 text-left">
                    <SortHeader label="Rating" sortKey="rating" currentKey={sortKey} currentDir={sortDir} onSort={handleSort} />
                  </th>
                )}
                <th className="px-4 py-3 text-right text-xs font-display font-bold uppercase tracking-wider text-muted"></th>
              </tr>
            </thead>
            <tbody>
              {pageRows.length === 0 ? (
                <tr>
                  <td colSpan={room ? 6 : 4} className="px-4 py-8 text-center text-muted">
                    No games in the catalogue.
                  </td>
                </tr>
              ) : (
                pageRows.map((g) => {
                  const isSelected = !!g.id && selectedIds.has(g.id);
                  const matchReason = parsedSearch.text ? getMatchReason(g, parsedSearch.text) : null;
                  return (
                    <tr key={g.id ?? `${g.name}|${g.manufacturer ?? ''}|${g.year ?? ''}`} className={`border-b border-border/50 transition-colors ${isSelected ? 'bg-neon-cyan/5' : 'hover:bg-raised/50'}`}>
                      {room && (
                        <td className="px-3 py-3">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => g.id && toggleSelected(g.id)}
                            disabled={!g.id}
                            className="accent-neon-cyan cursor-pointer"
                          />
                        </td>
                      )}
                      <td className="px-4 py-3">
                        {g.id ? (
                          <button
                            onClick={() => setInfoTarget(g)}
                            title="View catalogue details"
                            className="font-medium text-left bg-transparent border-0 p-0 cursor-pointer text-primary hover:text-neon-cyan hover:underline transition-colors"
                          >
                            {g.name}
                          </button>
                        ) : (
                          <div className="font-medium">{g.name}</div>
                        )}
                        {(g.manufacturer || g.year) && (
                          <div className="text-xs text-faint mt-0.5">
                            {[g.manufacturer, g.year].filter(Boolean).join(', ')}
                          </div>
                        )}
                        {matchReason && (
                          <div className="text-xs text-neon-amber/70 mt-0.5 italic">
                            matched {matchReason.field}: "{matchReason.value}"
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`text-xs px-2 py-0.5 rounded ${(g.mode || 'pinball') === 'pinball' ? 'bg-neon-amber/15 text-neon-amber' : 'bg-neon-cyan/15 text-neon-cyan'}`}>
                          {catalogueTypeLabel(g.type)}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <PlatformChips platforms={parsePlatforms(g.platforms)} roomTags={g.room_tags} />
                        {(g.availability?.length ?? 0) > 0 && (
                          <div className="mt-1">
                            <AvailabilityChips facts={g.availability} variants={g.atgames_variants} />
                          </div>
                        )}
                      </td>
                      {room && (
                        <td className="px-4 py-3">
                          {g.id && (() => {
                            const gameId = g.id;
                            const cr = communityRatings[gameId];
                            const ur = userRatings[gameId] || 0;
                            return (
                              <div className="flex items-center gap-1.5">
                                <StarRating rating={ur} onRate={(r) => handleRate(gameId, r)} />
                                {cr && cr.rating_count > 0 && (
                                  <RatingBadge
                                    avg={cr.avg_rating}
                                    count={cr.rating_count}
                                    to={sharedNames.has(g.name.toLowerCase()) ? `/games/${gameId}#ratings` : `/${room.roomSlug}/games/${encodeURIComponent(g.name)}#ratings`}
                                  />
                                )}
                              </div>
                            );
                          })()}
                        </td>
                      )}
                      <td className="px-4 py-3 text-right">
                        <div className="flex justify-end gap-1 flex-wrap">
                          {room && <NeonButton variant="ghost" onClick={() => { setActivateTable(''); setActivateTarget({ name: g.name, id: g.id }); }} className="text-xs px-2 py-1">Activate</NeonButton>}
                          {room && <NeonButton variant="ghost" onClick={() => { setPinTarget({ name: g.name, id: g.id }); setPinOnIScored(true); }} className="text-xs px-2 py-1">Pin</NeonButton>}
                          {room && <NeonButton variant="ghost" onClick={() => setTagTarget(g)} className="text-xs px-2 py-1">Tag</NeonButton>}
                          {room && (
                            <NeonButton
                              variant={g.catalogue_style_id ? 'secondary' : 'ghost'}
                              onClick={async () => {
                                let framing = { bgZoom: null, bgPosX: null, bgPosY: null } as
                                  { bgZoom: number | null; bgPosX: number | null; bgPosY: number | null };
                                try {
                                  const st = await api.get<{ bgZoom: number | null; bgPosX: number | null; bgPosY: number | null }>(
                                    `${prefix}/game_library/${encodeURIComponent(g.name)}/style`);
                                  framing = { bgZoom: st.bgZoom ?? null, bgPosX: st.bgPosX ?? null, bgPosY: st.bgPosY ?? null };
                                } catch { /* no library row yet -> unframed */ }
                                setStyleTarget({ row: g, ...framing });
                              }}
                              className="text-xs px-2 py-1"
                            >
                              Style
                            </NeonButton>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {sortedGames.length > 0 && (
          <Pagination
            page={currentPage}
            totalPages={totalPages}
            onPageChange={setPage}
            total={sortedGames.length}
            pageStart={pageStart}
            pageEnd={Math.min(pageStart + ROWS_PER_PAGE, sortedGames.length)}
          />
        )}
      </NeonCard>

      {/* Sticky bulk-action bar — appears whenever ≥1 row is selected. */}
      {room && selectedIds.size > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 bg-surface border border-neon-cyan/50 rounded-lg shadow-lg px-4 py-2 flex items-center gap-2">
          <span className="text-xs text-primary">
            {selectedIds.size} selected
          </span>
          <span className="text-faint">·</span>
          <NeonButton variant="ghost" onClick={() => setBulkTagOpen(true)} className="text-xs px-2 py-1">Tag…</NeonButton>
          <NeonButton variant="ghost" onClick={() => setBulkUntagOpen(true)} className="text-xs px-2 py-1">Untag…</NeonButton>
          <NeonButton variant="ghost" onClick={() => setBulkActivateOpen(true)} className="text-xs px-2 py-1">Activate…</NeonButton>
          <NeonButton variant="ghost" onClick={() => setBulkPinOpen(true)} className="text-xs px-2 py-1">Pin</NeonButton>
          <button onClick={clearSelection} className="text-xs text-faint hover:text-primary underline ml-2">Clear</button>
        </div>
      )}

      {/* Catalogue detail popup — opened by clicking a row's title. */}
      {infoTarget && infoTarget.id && (
        <GameInfoModal
          gameId={infoTarget.id}
          seedName={infoTarget.name}
          seedManufacturer={infoTarget.manufacturer ?? null}
          seedYear={infoTarget.year ?? null}
          onClose={() => setInfoTarget(null)}
        />
      )}

      {/* Per-row Tag editor — chips with × + add input. */}
      {tagTarget && (
        <TagDialog
          game={tagTarget}
          existingTags={[...new Set(games.flatMap(g => g.room_tags ?? []))].sort()}
          onAdd={(tag) => handleAddTagToGame(tagTarget, tag)}
          onRemove={(tag) => handleRemoveTagFromGame(tagTarget, tag)}
          onClose={() => setTagTarget(null)}
        />
      )}

      {/* Bulk-tag prompt — single tag applied to selectedIds. */}
      {bulkTagOpen && (
        <BulkTagDialog
          count={selectedIds.size}
          existingTags={[...new Set(games.flatMap(g => g.room_tags ?? []))].sort()}
          onApply={handleBulkTag}
          onClose={() => setBulkTagOpen(false)}
        />
      )}

      {/* S23.5 — bulk-untag prompt; same dialog in 'untag' mode. */}
      {bulkUntagOpen && (
        <BulkTagDialog
          count={selectedIds.size}
          mode="untag"
          existingTags={[...new Set(games.flatMap(g => g.room_tags ?? []))].sort()}
          onApply={handleBulkUntag}
          onClose={() => setBulkUntagOpen(false)}
        />
      )}

      {/* Bulk activate — pick a tournament; sequential per-game activation. */}
      {bulkActivateOpen && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-border rounded-lg p-6 w-full max-w-sm">
            <h2 className="font-display text-lg font-bold mb-2">Bulk Activate</h2>
            <p className="text-muted text-sm mb-4">
              Activate <span className="text-primary font-medium">{selectedIds.size}</span> selected
              game{selectedIds.size !== 1 ? 's' : ''} in which tournament? Games that fail
              tournament platform rules will be skipped.
            </p>
            <div className="space-y-2 mb-4">
              {tournaments.map(t => (
                <NeonButton
                  key={t.id}
                  variant="secondary"
                  className="w-full text-left"
                  onClick={() => handleBulkActivate(t.id)}
                >
                  {t.name}
                </NeonButton>
              ))}
              {tournaments.length === 0 && <p className="text-faint text-sm">No active tournaments.</p>}
            </div>
            <NeonButton variant="ghost" onClick={() => setBulkActivateOpen(false)}>Cancel</NeonButton>
          </div>
        </div>
      )}

      {/* Bulk pin — confirm + iScored toggle. */}
      {bulkPinOpen && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-border rounded-lg p-6 w-full max-w-sm">
            <h2 className="font-display text-lg font-bold mb-2">Bulk Pin</h2>
            <p className="text-muted text-sm mb-4">
              Pin <span className="text-primary font-medium">{selectedIds.size}</span> game{selectedIds.size !== 1 ? 's' : ''} without a tournament.
              Pinned games are listed in Game States, not on the Leaderboard. To show a game there, activate it in a
              tournament. Games already pinned in this room will be skipped.
            </p>
            <label className="flex items-start gap-2 mb-4 cursor-pointer">
              <input
                type="checkbox"
                checked={pinOnIScored}
                onChange={e => setPinOnIScored(e.target.checked)}
                className="mt-0.5 cursor-pointer accent-neon-cyan"
              />
              <span className="text-sm text-primary">
                Also create on iScored
                <span className="block text-xs text-faint">
                  Skipped automatically if iScored isn't configured.
                </span>
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <NeonButton variant="ghost" onClick={() => setBulkPinOpen(false)}>Cancel</NeonButton>
              <NeonButton onClick={() => handleBulkPin(pinOnIScored)}>Pin {selectedIds.size}</NeonButton>
            </div>
          </div>
        </div>
      )}

      {activateTarget && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-border rounded-lg p-6 w-full max-w-sm">
            <h2 className="font-display text-lg font-bold mb-2">Activate Game</h2>
            <p className="text-muted text-sm mb-4">
              Activate <span className="text-primary font-medium">{activateTarget.name}</span> for which tournament?
            </p>
            {versions.length > 1 && (
              <div className="mb-4">
                <Select id="activate-table" label={`Table version (VPS lists ${versions.length})`} value={activateTable} onChange={e => setActivateTable(e.target.value)} disabled={activatingFor !== null}>
                  <option value="">Any version</option>
                  {versions.map(v => (
                    <option key={v.vpsTableId} value={v.vpsTableId}>
                      {[versionLabel(v), v.authors.length > 0 ? `by ${v.authors.join(', ')}` : null, v.tableFormat].filter(Boolean).join(' · ')}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <div className="space-y-2 mb-4">
              {tournaments.map(t => (
                <NeonButton
                  key={t.id}
                  variant="secondary"
                  className="w-full text-left"
                  onClick={() => handleActivate(t.id)}
                  disabled={activatingFor !== null}
                >
                  {activatingFor === t.id ? 'Activating...' : t.name}
                </NeonButton>
              ))}
              {tournaments.length === 0 && <p className="text-faint text-sm">No active tournaments.</p>}
            </div>
            <NeonButton variant="ghost" onClick={() => setActivateTarget(null)} disabled={activatingFor !== null}>
              Cancel
            </NeonButton>
          </div>
        </div>
      )}

      {pinTarget && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-border rounded-lg p-6 w-full max-w-sm">
            <h2 className="font-display text-lg font-bold mb-2">Pin Game</h2>
            <p className="text-muted text-sm mb-4">
              Pin <span className="text-primary font-medium">{pinTarget.name}</span> to this room without a tournament.
              It does not appear on the Leaderboard: it is listed in Game States, where you can also delete it. Its
              scores count as free play and show in Room Scores. To put the game on the Leaderboard, activate it in a
              tournament.
            </p>
            <label className="flex items-start gap-2 mb-4 cursor-pointer">
              <input
                type="checkbox"
                checked={pinOnIScored}
                onChange={e => setPinOnIScored(e.target.checked)}
                disabled={pinSubmitting}
                className="mt-0.5 cursor-pointer accent-neon-cyan"
              />
              <span className="text-sm text-primary">
                Also create on iScored
                <span className="block text-xs text-faint">
                  Scores entered in Arcaid are sent to that iScored board; scores entered on iScored do not come back.
                  Skipped automatically if iScored isn't configured.
                </span>
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <NeonButton variant="ghost" onClick={() => setPinTarget(null)} disabled={pinSubmitting}>
                Cancel
              </NeonButton>
              <NeonButton onClick={handlePin} disabled={pinSubmitting}>
                {pinSubmitting ? 'Pinning...' : 'Pin'}
              </NeonButton>
            </div>
          </div>
        </div>
      )}

      {/* v2.124.0 (C3) — the card-art editor. This page edits the ROOM DEFAULT
          for a game (game_room_game_library), so the target is the library row
          itself and there is no "set as default" twin: it IS the default. */}
      {styleTarget && room && (
        <CardStyleEditorSheet
          roomId={room.roomId}
          slug={room.roomSlug}
          roomName={room.roomName}
          target={{ kind: 'library', gameName: styleTarget.row.name }}
          source={{
            gameName: styleTarget.row.name,
            displayName: styleTarget.row.display_name || null,
            imageUrl: styleTarget.row.image_url ?? null,
            catalogueStyleId: styleTarget.row.catalogue_style_id ?? null,
            styleHeaderDisabled: styleTarget.row.style_header_disabled === 1,
            bgZoom: styleTarget.bgZoom,
            bgPosX: styleTarget.bgPosX,
            bgPosY: styleTarget.bgPosY,
          }}
          toast={toast}
          onApplied={fetchGames}
          onClose={() => setStyleTarget(null)}
        />
      )}
    </div>
  );
}
