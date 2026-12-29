import { useEffect, useRef, useState, useMemo } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import Papa from 'papaparse';
import { api } from '../lib/api';
import { useOptionalRoom } from '../contexts/RoomContext';
import { useToast } from '../components/Toast';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import type { JumpItem } from '../components/parts/JumpList';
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
import { SearchInput, Select, TextInput } from '../components/parts/Field';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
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

const JUMP: JumpItem[] = [
  { id: 'library-games', title: 'Games', tone: 'cyan' },
  { id: 'library-import', title: 'Import', tone: 'violet' },
];

/** The list's order, as one menu: `key:direction`. */
const SORTS = [
  ['name:asc', 'Name, A to Z'], ['name:desc', 'Name, Z to A'],
  ['mode:asc', 'Type, A to Z'], ['mode:desc', 'Type, Z to A'],
  ['platforms:asc', 'Platform, A to Z'], ['platforms:desc', 'Platform, Z to A'],
  ['rating:desc', 'Highest rated'], ['rating:asc', 'Lowest rated'],
] as const;

/** A toggle in a wrapping row: a platform, an existing tag, a page number. */
const chipClass = (on = false) =>
  `part-focus min-h-9 cursor-pointer rounded border px-3 py-1 text-[13px] transition-colors pointer-coarse:min-h-11 disabled:cursor-not-allowed disabled:opacity-50 ${
    on ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-border bg-raised text-muted hover:text-primary'
  }`;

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
  const inputRef = useRef<HTMLInputElement>(null);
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
    <Dialog
      open
      onOpenChange={next => { if (!next) onClose(); }}
      label="Tags"
      title={`Tag ${game.name}`}
      description={(game.manufacturer || game.year) ? [game.manufacturer, game.year].filter(Boolean).join(', ') : undefined}
      initialFocusRef={inputRef}
      footer={<Button variant="secondary" onClick={onClose}>Done</Button>}
    >
      {tags.length > 0 ? (
        <div className="flex flex-wrap gap-1 mb-3">
          {tags.map(t => (
            <span key={t} className="inline-flex items-center gap-1 min-h-9 rounded border border-neon-amber/40 bg-neon-amber/10 pl-3 text-[13px] text-neon-amber">
              {getPlatformDisplay(t)}
              <button
                type="button"
                onClick={() => onRemove(t)}
                className="part-focus min-h-9 min-w-9 cursor-pointer rounded text-base hover:text-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                aria-label={`Remove tag ${t}`}
              >×</button>
            </span>
          ))}
        </div>
      ) : (
        <p className="mb-3 text-[13px] text-muted">No tags yet.</p>
      )}
      <div className="flex items-end gap-2">
        <TextInput
          ref={inputRef}
          id="tag-game-input"
          label="New tag"
          className="flex-1 min-w-0"
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
          placeholder="e.g. WMS"
          maxLength={50}
        />
        <Button onClick={submit} disabled={!input.trim()} className="min-h-11">Add</Button>
      </div>
      {suggestions.length > 0 && (
        <div className="mt-3">
          <p className="mb-2 text-[13px] text-muted">Existing tags in this room:</p>
          <div className="flex flex-wrap gap-2">
            {suggestions.map(t => (
              <button
                key={t}
                type="button"
                onClick={() => setInput(t)}
                className={chipClass()}
              >
                {getPlatformDisplay(t)}
              </button>
            ))}
          </div>
        </div>
      )}
    </Dialog>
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
  const inputRef = useRef<HTMLInputElement>(null);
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
    <Dialog
      open
      onOpenChange={next => { if (!next && !applying) onClose(); }}
      label="Tags"
      title={isUntag ? 'Bulk Untag' : 'Bulk Tag'}
      description={isUntag ? (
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
      initialFocusRef={inputRef}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={applying}>Cancel</Button>
          <Button onClick={submit} disabled={!input.trim() || applying}>
            {applying ? 'Applying…' : `${isUntag ? 'Untag' : 'Tag'} ${count}`}
          </Button>
        </>
      )}
    >
      <TextInput
        ref={inputRef}
        id="bulk-tag-input"
        label="Tag"
        value={input}
        onChange={e => setInput(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
        placeholder="e.g. WMS"
        maxLength={50}
        disabled={applying}
      />
      {existingTags.length > 0 && (
        <div className="mt-3">
          <p className="mb-2 text-[13px] text-muted">Existing tags in this room:</p>
          <div className="flex flex-wrap gap-2">
            {existingTags.map(t => (
              <button
                key={t}
                type="button"
                onClick={() => setInput(t)}
                disabled={applying}
                className={chipClass()}
              >
                {getPlatformDisplay(t)}
              </button>
            ))}
          </div>
        </div>
      )}
    </Dialog>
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
    return <p className="mt-4 text-[13px] text-muted">{total} game{total !== 1 ? 's' : ''}</p>;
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

  return (
    <nav aria-label="Pages" className="mt-4 flex flex-wrap items-center justify-between gap-3">
      <p className="text-[13px] text-muted">
        Showing {pageStart + 1}–{pageEnd} of {total}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" onClick={() => onPageChange(page - 1)} disabled={page <= 1} className={chipClass()}>
          Prev
        </button>
        {withGaps.map((p, i) =>
          p === 'ellipsis' ? (
            <span key={`e${i}`} className="px-1 text-[13px] text-muted">…</span>
          ) : (
            <button key={p} type="button" onClick={() => onPageChange(p)} aria-current={p === page ? 'page' : undefined} className={chipClass(p === page)}>
              {p}
            </button>
          )
        )}
        <button type="button" onClick={() => onPageChange(page + 1)} disabled={page >= totalPages} className={chipClass()}>
          Next
        </button>
      </div>
    </nav>
  );
}

/** Choosing a file: the button opens the hidden file input beside it, so it works from the keyboard. */
function FileButton({ id, label, busy, onChange }: {
  id: string; label: string; busy: boolean; onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={ref} type="file" accept=".csv" onChange={onChange} className="hidden" id={id} disabled={busy} />
      <Button size="sm" onClick={() => ref.current?.click()} disabled={busy}>{busy ? 'Importing...' : label}</Button>
    </>
  );
}

/** A count over what it counts, for the import previews. */
function Count({ n, label, className }: { n: number; label: string; className: string }) {
  return (
    <div className="rounded bg-raised/60 px-3 py-2">
      <div className={`font-display text-lg ${className}`}>{n}</div>
      <div className="text-[13px] text-muted">{label}</div>
    </div>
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
  // The running bulk action: a tournament's id, 'pin', or null. Its dialog stays until the summary.
  const [bulkRunning, setBulkRunning] = useState<string | null>(null);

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
    setBulkRunning(tournamentId);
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
    setBulkRunning(null);
    setBulkActivateOpen(false);
    clearSelection();
  };

  // Bulk pin: same loop pattern. UNIQUE-pinned-per-room collisions surface as
  // failures in the summary rather than blocking the rest of the batch.
  const handleBulkPin = async (createOnIScored: boolean) => {
    if (!room || selectedIds.size === 0) return;
    const idToName = new Map(games.filter(g => g.id).map(g => [g.id!, g.name]));
    const picked = [...selectedIds].flatMap(id => idToName.has(id) ? [{ id, name: idToName.get(id)! }] : []);
    setBulkRunning('pin');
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
    setBulkRunning(null);
    setBulkPinOpen(false);
    clearSelection();
  };

  const sub = "The tables and games this room can play, from Arcaid's shared catalogue.";
  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Game Library" sub={sub} />
        <div className="mt-6"><SkeletonRows count={8} label="Loading the game library" /></div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      <PageTitle
        title="Game Library"
        sub={sub}
        actions={room && <Button size="sm" onClick={() => setShowAddForm(!showAddForm)}>{showAddForm ? 'Close' : 'Add Game'}</Button>}
      />
      <PageShell width="admin" jump={JUMP} className={`mt-6${room && selectedIds.size > 0 ? ' pb-32' : ''}`}>
        <PanelGroup id="library-games" tone="cyan" title="Games" sub="Find a game, then activate it in a tournament, pin it, tag it or style its card.">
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

          <Panel wide title={`Games (${sortedGames.length})`}>
            <div className="grid gap-x-6 gap-y-5 lg:grid-cols-[minmax(0,1fr)_15rem]">
              <SearchInput
                id="library-search"
                label="Search"
                placeholder="Search games..."
                hint="Name, manufacturer, year, designer, theme, table author, other names, platform or tag. For a range of years type 2001-2020."
                value={search}
                onChange={e => setSearch(e.target.value)}
                onClear={() => setSearch('')}
              />
              <Select
                id="library-sort"
                label="Sort by"
                value={`${sortKey}:${sortDir}`}
                onChange={e => {
                  const [key, dir] = e.target.value.split(':') as [SortKey, SortDir];
                  setSortKey(key);
                  setSortDir(dir);
                }}
              >
                {SORTS.filter(([v]) => room || !v.startsWith('rating')).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
              </Select>
            </div>
            {(parsedSearch.minYear !== null || parsedSearch.text !== search.trim()) && (
              <p className="mt-2 text-[13px] text-neon-cyan">
                {parsedSearch.minYear !== null && <span>Years {parsedSearch.minYear} to {parsedSearch.maxYear}</span>}
                {parsedSearch.minYear !== null && parsedSearch.text && ' · '}
                {parsedSearch.text && <span>matching "<span className="text-primary">{parsedSearch.text}</span>"</span>}
              </p>
            )}
            <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1">
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-primary pointer-coarse:min-h-11">
                <input type="checkbox" checked={showPinball} onChange={e => setShowPinball(e.target.checked)} className="accent-neon-cyan" />
                Pinball
              </label>
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-primary pointer-coarse:min-h-11">
                <input type="checkbox" checked={showVideoGame} onChange={e => setShowVideoGame(e.target.checked)} className="accent-neon-cyan" />
                Video Games
              </label>
            </div>
            {(allPlatforms.length > 0 || room) && (
              <div className="mt-3">
                <p className="mb-2 text-[13px] font-semibold text-muted" id="library-platforms">Platforms</p>
                <div className="flex flex-wrap items-center gap-2" role="group" aria-labelledby="library-platforms">
                  {allPlatforms.map(p => (
                    <button key={p} type="button" onClick={() => togglePlatform(p)} aria-pressed={platformFilter.has(p)} className={chipClass(platformFilter.has(p))}>
                      {getPlatformDisplay(p)}
                    </button>
                  ))}
                  {platformFilter.size > 0 && <Button variant="secondary" size="xs" onClick={() => setPlatformFilter(new Set())}>Clear platforms</Button>}
                  {room && !showAddPlatform && <Button variant="secondary" size="xs" onClick={() => setShowAddPlatform(true)}>+ Add a platform</Button>}
                </div>
                {showAddPlatform && (
                  <div className="mt-5 flex flex-wrap items-end gap-2">
                    <TextInput
                      id="library-new-platform"
                      label="New platform"
                      className="min-w-0 max-w-xs flex-1"
                      value={newPlatformName}
                      onChange={e => setNewPlatformName(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') addPlatform(); if (e.key === 'Escape') { setShowAddPlatform(false); setNewPlatformName(''); } }}
                      placeholder="e.g. VPXS"
                      autoFocus
                    />
                    <Button className="min-h-11" onClick={addPlatform}>Add</Button>
                    <Button className="min-h-11" variant="secondary" onClick={() => { setShowAddPlatform(false); setNewPlatformName(''); }}>Cancel</Button>
                  </div>
                )}
              </div>
            )}

            {pageRows.length === 0 ? (
              <p className="mt-6 text-sm text-muted">{games.length === 0 ? 'No games in the catalogue.' : 'No game matches. Change the search or the filters.'}</p>
            ) : (
              <>
                {room && (
                  <label className="mt-5 flex min-h-9 w-fit cursor-pointer items-center gap-3 px-3 text-[13px] text-muted pointer-coarse:min-h-11">
                    <input
                      type="checkbox"
                      checked={pageRows.every(r => r.id && selectedIds.has(r.id))}
                      onChange={() => togglePageSelectAll(pageRows)}
                      className="cursor-pointer accent-neon-cyan"
                    />
                    Select all on this page
                  </label>
                )}
                <ul className={`m-0 list-none space-y-2 p-0 ${room ? 'mt-2' : 'mt-5'}`} aria-label="Games">
                  {pageRows.map(g => {
                    const isSelected = !!g.id && selectedIds.has(g.id);
                    const matchReason = parsedSearch.text ? getMatchReason(g, parsedSearch.text) : null;
                    const gameId = g.id;
                    const cr = gameId ? communityRatings[gameId] : undefined;
                    return (
                      <li
                        key={g.id ?? `${g.name}|${g.manufacturer ?? ''}|${g.year ?? ''}`}
                        className={`flex min-w-0 gap-3 rounded px-3 py-3 ${isSelected ? 'bg-neon-cyan/10' : 'bg-raised/60'}`}
                      >
                        {room && (
                          <input
                            type="checkbox"
                            aria-label={`Select ${g.name}`}
                            checked={isSelected}
                            onChange={() => g.id && toggleSelected(g.id)}
                            disabled={!g.id}
                            className="mt-1 shrink-0 cursor-pointer self-start accent-neon-cyan"
                          />
                        )}
                        <div className="flex min-w-0 flex-1 flex-col gap-3 2xl:flex-row 2xl:items-center 2xl:justify-between">
                          <div className="min-w-0">
                            {g.id ? (
                              <button
                                type="button"
                                onClick={() => setInfoTarget(g)}
                                title="View catalogue details"
                                className="part-focus cursor-pointer rounded border-0 bg-transparent p-0 text-left text-sm font-semibold text-primary wrap-anywhere hover:text-neon-cyan hover:underline"
                              >
                                {g.name}
                              </button>
                            ) : (
                              <div className="text-sm font-semibold wrap-anywhere">{g.name}</div>
                            )}
                            <div className="mt-0.5 text-[13px] text-muted wrap-anywhere">
                              {[catalogueTypeLabel(g.type), [g.manufacturer, g.year].filter(Boolean).join(', '), g.catalogue_style_id && 'Card styled'].filter(Boolean).join(' · ')}
                            </div>
                            {matchReason && (
                              <div className="mt-0.5 text-[13px] text-neon-amber wrap-anywhere">
                                matched {matchReason.field}: "{matchReason.value}"
                              </div>
                            )}
                            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                              <PlatformChips platforms={parsePlatforms(g.platforms)} roomTags={g.room_tags} />
                              {(g.availability?.length ?? 0) > 0 && <AvailabilityChips facts={g.availability} variants={g.atgames_variants} />}
                            </div>
                          </div>
                          {room && (
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 2xl:shrink-0 2xl:justify-end">
                              {gameId && (
                                <div className="flex items-center gap-1.5">
                                  <StarRating rating={userRatings[gameId] || 0} onRate={(r) => handleRate(gameId, r)} />
                                  {cr && cr.rating_count > 0 && (
                                    <RatingBadge
                                      avg={cr.avg_rating}
                                      count={cr.rating_count}
                                      to={sharedNames.has(g.name.toLowerCase()) ? `/games/${gameId}#ratings` : `/${room.roomSlug}/games/${encodeURIComponent(g.name)}#ratings`}
                                    />
                                  )}
                                </div>
                              )}
                              <div className="flex flex-wrap gap-2" role="group" aria-label={`Actions for ${g.name}`}>
                                <Button variant="secondary" size="xs" onClick={() => { setActivateTable(''); setActivateTarget({ name: g.name, id: g.id }); }}>Activate</Button>
                                <Button variant="secondary" size="xs" onClick={() => { setPinTarget({ name: g.name, id: g.id }); setPinOnIScored(true); }}>Pin</Button>
                                <Button variant="secondary" size="xs" onClick={() => setTagTarget(g)}>Tag</Button>
                                <Button
                                  variant="secondary"
                                  size="xs"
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
                                >
                                  Style
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <Pagination
                  page={currentPage}
                  totalPages={totalPages}
                  onPageChange={setPage}
                  total={sortedGames.length}
                  pageStart={pageStart}
                  pageEnd={Math.min(pageStart + ROWS_PER_PAGE, sortedGames.length)}
                />
              </>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="library-import" tone="violet" title="Import" sub="Add many at once from a spreadsheet saved as CSV. You see what will happen before anything is saved.">
          <Panel title="Games">
            <p className="mb-4 text-sm text-muted">Games Arcaid already knows are matched. New ones are sent to the catalogue.</p>
            <div className="flex flex-wrap gap-2">
              <FileButton id="csv-upload" label="Import CSV" busy={importing} onChange={handleFileUpload} />
              <Button variant="secondary" size="sm" onClick={downloadTemplate}>CSV Template</Button>
            </div>
          </Panel>
          {/* S23.4 — bulk historical score import: the same parse-preview-commit ritual. */}
          {room && (
            <Panel title="Old scores">
              <p className="mb-4 text-sm text-muted">Scores from before the room used Arcaid. They join the room's scores, not a running tournament.</p>
              <div className="flex flex-wrap gap-2">
                <FileButton id="score-csv-upload" label="Import Scores" busy={scoreImporting} onChange={handleScoreFileUpload} />
                <Button variant="secondary" size="sm" onClick={downloadScoreTemplate}>Scores Template</Button>
              </div>
            </Panel>
          )}
      {/* S23.4 — score-import preview. Nothing is written until Import is
          clicked; `needs_review` and `error` rows are excluded from the commit. */}
      {scorePreview && (
        <Panel wide title={`Score import preview (${scorePreview.summary.total} rows)`}>
          <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Count n={scorePreview.summary.ok} label="ready to import" className="text-neon-green" />
            <Count n={scorePreview.summary.needs_review} label="ambiguous game name" className="text-neon-amber" />
            <Count n={scorePreview.summary.error} label="not importable" className="ink-danger" />
          </div>

          {(scorePreview.summary.needs_review > 0 || scorePreview.summary.error > 0) && (
            <ul className="m-0 mb-4 max-h-80 list-none space-y-2 overflow-y-auto p-0" aria-label="Rows that will not be imported">
              {scorePreview.rows.filter(r => r.bucket !== 'ok').map(r => (
                <li key={r.index} className="rounded bg-raised/60 px-3 py-2 text-[13px] text-muted wrap-anywhere">
                  <span className="text-sm font-semibold text-primary">{r.input.game_name}</span> · {r.input.player_name} · row {r.index + 1}
                  <span className={`block ${r.bucket === 'error' ? 'ink-danger' : 'text-neon-amber'}`}>
                    {r.error || (r.bucket === 'needs_review' ? 'Ambiguous game name' : 'Not importable')}
                  </span>
                  {r.candidates && r.candidates.length > 0 && (
                    <span className="block">
                      Could be: {r.candidates.map(c => `${c.name}${c.manufacturer ? ` (${c.manufacturer}${c.year ? ` ${c.year}` : ''})` : ''}`).join(' · ')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}

          <p className="mb-4 text-[13px] text-muted">
            Imported scores are recorded as historical room scores. They appear on this room's
            scores and game pages, are not attached to any
            running tournament, and are not posted to the global Arcaid scoreboard.
          </p>

          <div className="flex flex-wrap gap-2">
            <Button onClick={commitScorePreview} disabled={scoreCommitting || scorePreview.summary.ok === 0}>
              {scoreCommitting ? 'Importing…' : `Import ${scorePreview.summary.ok} score${scorePreview.summary.ok !== 1 ? 's' : ''}`}
            </Button>
            <Button variant="secondary" onClick={() => setScorePreview(null)} disabled={scoreCommitting}>Cancel</Button>
          </div>
        </Panel>
      )}

      {/* v2.5.0: CSV preview panel — categorized rows + per-row decision UI. */}
      {csvPreview && (
        <Panel wide title={`Game import preview (${csvPreview.summary.total} rows)`}>
          <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Count n={csvPreview.summary.auto_link} label="already in the catalogue" className="text-neon-green" />
            <Count n={csvPreview.summary.auto_submit} label="new, will be sent in" className="text-neon-cyan" />
            <Count n={csvPreview.summary.needs_review} label="need your decision" className="text-neon-amber" />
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
              <p className="mb-2 text-sm text-muted">Pick a decision for each ambiguous row:</p>
              <div className="space-y-2">
                {csvPreview.rows.filter(r => r.bucket === 'needs_review').map(r => {
                  const decision = csvDecisions[r.index];
                  return (
                    <div key={r.index} className="rounded bg-raised/60 px-3 py-3 text-sm">
                      <div className="font-medium text-primary mb-2">{r.input.name}</div>
                      <div className="mb-1 text-[13px] text-muted">Possible duplicates already in the catalogue:</div>
                      <div className="mb-3 space-y-1">
                        {r.candidates.possible.map(p => (
                          <div key={p.id} className="text-[13px] text-primary wrap-anywhere">
                            {p.name}
                            {(p.manufacturer || p.year) && <span className="ml-2 text-muted">({[p.manufacturer, p.year].filter(Boolean).join(', ')})</span>}
                          </div>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => setCsvDecisions(prev => ({ ...prev, [r.index]: { decision: 'submit_to_global' } }))}
                          aria-pressed={decision?.decision === 'submit_to_global'}
                          className={chipClass(decision?.decision === 'submit_to_global')}
                        >
                          Submit as new (pending)
                        </button>
                        <button
                          type="button"
                          onClick={() => setCsvDecisions(prev => { const n = { ...prev }; delete n[r.index]; return n; })}
                          className={chipClass()}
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
            <Button onClick={commitCsvPreview} disabled={csvCommitting}>
              {csvCommitting ? 'Importing…' : `Import ${Object.keys(csvDecisions).length} rows`}
            </Button>
            <Button variant="secondary" onClick={() => { setCsvPreview(null); setCsvDecisions({}); }} disabled={csvCommitting}>
              Cancel
            </Button>
          </div>
        </Panel>
      )}

        </PanelGroup>
      </PageShell>

      {/* Sticky bulk-action bar — appears whenever ≥1 row is selected. */}
      {room && selectedIds.size > 0 && (
        <div className="fixed bottom-4 left-1/2 z-40 flex w-max max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded border border-neon-cyan/50 bg-surface px-4 py-3 shadow-lg">
          <span className="text-sm text-primary">{selectedIds.size} selected</span>
          <Button variant="secondary" size="xs" onClick={() => setBulkTagOpen(true)}>Tag…</Button>
          <Button variant="secondary" size="xs" onClick={() => setBulkUntagOpen(true)}>Untag…</Button>
          <Button variant="secondary" size="xs" onClick={() => setBulkActivateOpen(true)}>Activate…</Button>
          <Button variant="secondary" size="xs" onClick={() => setBulkPinOpen(true)}>Pin</Button>
          <Button variant="secondary" size="xs" onClick={clearSelection}>Clear</Button>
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
        <Dialog
          open
          onOpenChange={next => { if (!next && bulkRunning === null) setBulkActivateOpen(false); }}
          label="Activate"
          title="Bulk Activate"
          description={(
            <>
              Activate <span className="text-primary font-medium">{selectedIds.size}</span> selected
              game{selectedIds.size !== 1 ? 's' : ''} in which tournament? Games that fail
              tournament platform rules will be skipped.
            </>
          )}
          footer={<Button variant="secondary" onClick={() => setBulkActivateOpen(false)} disabled={bulkRunning !== null}>Cancel</Button>}
        >
          <div className="space-y-2">
            {tournaments.map(t => (
              <Button
                key={t.id}
                variant="secondary"
                className="w-full"
                onClick={() => handleBulkActivate(t.id)}
                disabled={bulkRunning !== null}
              >
                {bulkRunning === t.id ? 'Activating...' : t.name}
              </Button>
            ))}
            {tournaments.length === 0 && <p className="text-sm text-muted">No active tournaments.</p>}
          </div>
        </Dialog>
      )}

      {/* Bulk pin — confirm + iScored toggle. */}
      {bulkPinOpen && (
        <Dialog
          open
          onOpenChange={next => { if (!next && bulkRunning === null) setBulkPinOpen(false); }}
          label="Pin"
          title="Bulk Pin"
          description={(
            <>
              Pin <span className="text-primary font-medium">{selectedIds.size}</span> game{selectedIds.size !== 1 ? 's' : ''} without a tournament.
              Pinned games are listed in Game States, not on the Leaderboard. To show a game there, activate it in a
              tournament. Games already pinned in this room will be skipped.
            </>
          )}
          footer={(
            <>
              <Button variant="secondary" onClick={() => setBulkPinOpen(false)} disabled={bulkRunning !== null}>Cancel</Button>
              <Button onClick={() => handleBulkPin(pinOnIScored)} disabled={bulkRunning !== null} aria-busy={bulkRunning !== null || undefined}>
                {bulkRunning !== null ? 'Pinning...' : `Pin ${selectedIds.size}`}
              </Button>
            </>
          )}
        >
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={pinOnIScored}
              disabled={bulkRunning !== null}
              onChange={e => setPinOnIScored(e.target.checked)}
              className="mt-0.5 cursor-pointer accent-neon-cyan"
            />
            <span className="text-sm text-primary">
              Also create on iScored
              <span className="block text-[13px] text-muted">
                Skipped automatically if iScored isn't configured.
              </span>
            </span>
          </label>
        </Dialog>
      )}

      {activateTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && activatingFor === null) setActivateTarget(null); }}
          label="Activate"
          title="Activate Game"
          description={(
            <>
              Activate <span className="text-primary font-medium">{activateTarget.name}</span> for which tournament?
            </>
          )}
          footer={(
            <Button variant="secondary" onClick={() => setActivateTarget(null)} disabled={activatingFor !== null}>
              Cancel
            </Button>
          )}
        >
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
          <div className="space-y-2">
            {tournaments.map(t => (
              <Button
                key={t.id}
                variant="secondary"
                className="w-full"
                onClick={() => handleActivate(t.id)}
                disabled={activatingFor !== null}
              >
                {activatingFor === t.id ? 'Activating...' : t.name}
              </Button>
            ))}
            {tournaments.length === 0 && <p className="text-sm text-muted">No active tournaments.</p>}
          </div>
        </Dialog>
      )}

      {pinTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !pinSubmitting) setPinTarget(null); }}
          label="Pin"
          title="Pin Game"
          description={(
            <>
              Pin <span className="text-primary font-medium">{pinTarget.name}</span> to this room without a tournament.
              It does not appear on the Leaderboard: it is listed in Game States, where you can also delete it. Its
              scores count as free play and show in Room Scores. To put the game on the Leaderboard, activate it in a
              tournament.
            </>
          )}
          footer={(
            <>
              <Button variant="secondary" onClick={() => setPinTarget(null)} disabled={pinSubmitting}>Cancel</Button>
              <Button onClick={handlePin} disabled={pinSubmitting}>{pinSubmitting ? 'Pinning...' : 'Pin'}</Button>
            </>
          )}
        >
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={pinOnIScored}
              onChange={e => setPinOnIScored(e.target.checked)}
              disabled={pinSubmitting}
              className="mt-0.5 cursor-pointer accent-neon-cyan"
            />
            <span className="text-sm text-primary">
              Also create on iScored
              <span className="block text-[13px] text-muted">
                Scores entered in Arcaid are sent to that iScored board; scores entered on iScored do not come back.
                Skipped automatically if iScored isn't configured.
              </span>
            </span>
          </label>
        </Dialog>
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
    </PageShell>
  );
}
